import { BACKEND_URL } from "@/lib/config";

/**
 * Solana Actions: maps the app's trend pages to the API's actions, so a Blink client (Dialect's, a
 * wallet's) shows a pasted trend link with its index and buttons to trade it (backend api/blinks.ts).
 * Spec: solana-developers/solana-actions, actions.json at the domain root, readable from any origin.
 */
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,OPTIONS",
  "access-control-allow-headers": "Content-Type, Authorization, Content-Encoding, Accept-Encoding, X-Accept-Action-Version, X-Accept-Blockchain-Ids",
};

export const dynamic = "force-static";

export function GET() {
  return Response.json({ rules: [{ pathPattern: "/t/*", apiPath: `${BACKEND_URL}/v1/actions/trend/*` }] }, { headers: CORS });
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}
