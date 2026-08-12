export default {
  async fetch(_request: Request): Promise<Response> {
    return new Response('obsidian-synclare worker', { status: 200 });
  },
};
