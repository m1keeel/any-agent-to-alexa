import "fastify";

declare module "fastify" {
  interface FastifyRequest {
    /** Raw request bytes captured by the Alexa JSON content-type parser. */
    rawBody: Buffer | null;
  }
}

export {};
