& {
  param([object]$InvocationInfo, [object[]]$ScriptArguments)

  # Invoke-Expression inherits the caller's scope and may expose an enclosing
  # script's MyInvocation; only trust $args when that invocation owns this body.
  $invokedAsScript = $false
  if ($null -ne $InvocationInfo -and $null -ne $InvocationInfo.MyCommand) {
    $commandScriptBlock = $InvocationInfo.MyCommand.ScriptBlock
    if ($null -ne $commandScriptBlock) {
      $looksLikeThisScript = $commandScriptBlock.ToString().Contains('param([object]$InvocationInfo, [object[]]$ScriptArguments)')
      $invokedAsScript = -not [string]::IsNullOrEmpty($InvocationInfo.MyCommand.Path) -and $looksLikeThisScript
    }
  }
  if (-not $invokedAsScript -or $null -eq $ScriptArguments) {
    $ScriptArguments = @()
  }

  # Parse arguments inside the scriptblock so `irm ... | iex` never binds
  # parameter variables in the caller's interactive scope.
  $installParameters = @{}
  $positionalArguments = @()
  $index = 0
  while ($index -lt $ScriptArguments.Count) {
    $argument = [string]$ScriptArguments[$index]
    if ($argument -match '^--?(?<name>[A-Za-z][A-Za-z0-9]*)(?:(?<separator>[:=])(?<value>.*))?$') {
      $parameterName = $Matches['name']
      $normalizedName = $parameterName.ToLowerInvariant()
      $value = [string]$Matches['value']
      if ($value.Length -eq 0) {
        if ($index + 1 -ge $ScriptArguments.Count) {
          throw "Parameter -$parameterName requires a value."
        }
        $index += 1
        $value = [string]$ScriptArguments[$index]
        if ($value -match '^--?[A-Za-z][A-Za-z0-9]*(?:[:=].*)?$') {
          throw "Parameter -$parameterName requires a value."
        }
      }
      switch ($normalizedName) {
        'version' { $installParameters['Version'] = $value }
        'installdir' { $installParameters['InstallDir'] = $value }
        'repo' { $installParameters['Repo'] = $value }
        default { throw "Unknown parameter: -$parameterName" }
      }
    } elseif ($argument -match '^--?[A-Za-z]') {
      throw "Unknown parameter: $argument"
    } else {
      $positionalArguments += $argument
    }
    $index += 1
  }

  $positionalNames = @('Version', 'InstallDir', 'Repo')
  for ($position = 0; $position -lt $positionalArguments.Count; $position += 1) {
    if ($position -ge $positionalNames.Count) {
      throw "Unexpected argument: $($positionalArguments[$position])"
    }
    $name = $positionalNames[$position]
    if ($installParameters.ContainsKey($name)) {
      throw "Parameter -$name was specified more than once."
    }
    $installParameters[$name] = $positionalArguments[$position]
  }

  & {
    param(
      [string]$Version = $(if ($env:AATA_VERSION) { $env:AATA_VERSION } else { 'latest' }),
      [string]$InstallDir = $(if ($env:AATA_INSTALL_DIR) { $env:AATA_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'aata\bin' }),
      [string]$Repo = 'm1keeel/any-agent-to-alexa'
    )

    $ErrorActionPreference = 'Stop'

    $osArchitecture = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture
    $processorArchitecture = $env:PROCESSOR_ARCHITECTURE
    $isX64 = [Environment]::Is64BitOperatingSystem `
      -and ($osArchitecture -eq [System.Runtime.InteropServices.Architecture]::X64 -or $processorArchitecture -eq 'AMD64') `
      -and $osArchitecture -ne [System.Runtime.InteropServices.Architecture]::Arm64

    if (-not $isX64) {
      throw "Unsupported architecture: $osArchitecture. AATA prebuilt binaries require 64-bit x64 Windows; use 'npx aata-agents' (Node.js >= 22.13) or build locally with 'pnpm build:binary'."
    }

    if ($Version -eq 'latest') {
      $downloadBase = "https://github.com/$Repo/releases/latest/download"
    } else {
      $tag = if ($Version.StartsWith('v')) { $Version } else { "v$Version" }
      $downloadBase = "https://github.com/$Repo/releases/download/$tag"
    }

    $archiveName = 'aata-windows-x64.zip'
    $tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("aata-install-" + [Guid]::NewGuid().ToString('N'))
    $previousSecurityProtocol = [System.Net.ServicePointManager]::SecurityProtocol
    New-Item -ItemType Directory -Path $tempDir -Force | Out-Null

    try {
      if (($previousSecurityProtocol -band [System.Net.SecurityProtocolType]::Tls12) -eq 0) {
        [System.Net.ServicePointManager]::SecurityProtocol = $previousSecurityProtocol -bor [System.Net.SecurityProtocolType]::Tls12
      }

      $archivePath = Join-Path $tempDir $archiveName
      $sumsPath = Join-Path $tempDir 'SHA256SUMS.txt'
      Invoke-WebRequest -Uri "$downloadBase/$archiveName" -OutFile $archivePath -UseBasicParsing
      Invoke-WebRequest -Uri "$downloadBase/SHA256SUMS.txt" -OutFile $sumsPath -UseBasicParsing

      $expectedHash = $null
      foreach ($line in Get-Content -Path $sumsPath) {
        $trimmed = $line.Trim()
        if (-not $trimmed) {
          continue
        }
        $parts = $trimmed -split '\s+', 2
        if ($parts.Count -ne 2) {
          continue
        }
        $digest = $parts[0].ToLowerInvariant()
        $name = $parts[1].Trim()
        if ($name.StartsWith('*')) {
          $name = $name.Substring(1)
        }
        if ($name.StartsWith('./')) {
          $name = $name.Substring(2)
        }
        if ($name -eq $archiveName) {
          $expectedHash = $digest
          break
        }
      }
      if (-not $expectedHash) {
        throw "Could not find a SHA-256 checksum for $archiveName in SHA256SUMS.txt."
      }

      $actualHash = (Get-FileHash -Algorithm SHA256 -Path $archivePath).Hash.ToLowerInvariant()
      if ($actualHash -ne $expectedHash) {
        throw "SHA-256 checksum mismatch for ${archiveName}: expected $expectedHash, got $actualHash."
      }

      $extractDir = Join-Path $tempDir 'extract'
      Expand-Archive -Path $archivePath -DestinationPath $extractDir -Force
      $extractedBinary = Join-Path $extractDir 'aata.exe'
      if (-not (Test-Path -Path $extractedBinary -PathType Leaf)) {
        throw "Archive $archiveName did not contain aata.exe."
      }

      New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
      $installedBinary = Join-Path $InstallDir 'aata.exe'
      Copy-Item -Path $extractedBinary -Destination $installedBinary -Force

      & $installedBinary '--version'
      $versionExitCode = $LASTEXITCODE
      if ($versionExitCode -ne 0) {
        throw "Installed aata.exe failed with exit code $versionExitCode."
      }

      $normalizedInstallDir = [Environment]::ExpandEnvironmentVariables($InstallDir).TrimEnd([char]'\')
      $environmentKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
      if ($null -eq $environmentKey) {
        throw 'Cannot open the current user Environment registry key.'
      }
      try {
        $rawUserPath = $environmentKey.GetValue(
          'Path',
          '',
          [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames
        )
        if ($null -eq $rawUserPath) {
          $rawUserPath = ''
        }
        $pathValueKind = if ($environmentKey.GetValueNames() -contains 'Path') {
          $environmentKey.GetValueKind('Path')
        } else {
          [Microsoft.Win32.RegistryValueKind]::ExpandString
        }
        $alreadyOnPath = $false
        foreach ($entry in ("$rawUserPath" -split ';')) {
          if (-not $entry) {
            continue
          }
          $expandedEntry = [Environment]::ExpandEnvironmentVariables($entry).TrimEnd([char]'\')
          if ($expandedEntry -ieq $normalizedInstallDir) {
            $alreadyOnPath = $true
            break
          }
        }
        if (-not $alreadyOnPath) {
          $currentUserPath = [string]$rawUserPath
          $newUserPath = if ($currentUserPath.Trim() -eq '') {
            $InstallDir
          } else {
            "$($currentUserPath.TrimEnd([char]';'));$InstallDir"
          }
          $environmentKey.SetValue('Path', $newUserPath, $pathValueKind)
        }
      } finally {
        $environmentKey.Close()
      }

      if (-not $alreadyOnPath) {
        try {
          if (-not ('AataInstall.NativeMethods' -as [type])) {
            Add-Type -TypeDefinition @'
namespace AataInstall {
    public static class NativeMethods {
        [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true, CharSet = System.Runtime.InteropServices.CharSet.Auto)]
        public static extern System.IntPtr SendMessageTimeout(
            System.IntPtr hWnd,
            uint Msg,
            System.UIntPtr wParam,
            string lParam,
            uint fuFlags,
            uint uTimeout,
            out System.UIntPtr lpdwResult);
    }
}
'@
          }
          [System.UIntPtr]$broadcastResult = [System.UIntPtr]::Zero
          $broadcastStatus = [AataInstall.NativeMethods]::SendMessageTimeout(
            [System.IntPtr]0xFFFF,
            0x001A,
            [System.UIntPtr]::Zero,
            'Environment',
            0x0002,
            5000,
            [ref]$broadcastResult
          )
          if ($broadcastStatus -eq [System.IntPtr]::Zero) {
            Write-Warning 'AATA updated your user PATH, but broadcasting the change failed or timed out; open a new terminal to pick it up.'
          }
        } catch {
          Write-Warning "AATA updated your user PATH, but broadcasting the change failed: $($_.Exception.Message)"
        }
        Write-Host "Added $InstallDir to your user PATH. Open a new terminal to use it."
      }
    } finally {
      [System.Net.ServicePointManager]::SecurityProtocol = $previousSecurityProtocol
      if (Test-Path -Path $tempDir) {
        Remove-Item -Path $tempDir -Recurse -Force
      }
    }
  } @installParameters
} $MyInvocation $args
