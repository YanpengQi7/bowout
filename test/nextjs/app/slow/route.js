import { after } from "next/server";

export const dynamic = "force-dynamic";

export async function GET(request) {
  if (new URL(request.url).searchParams.has("after")) {
    after(async () => { await new Promise(resolve => setTimeout(resolve, 1500)); console.log("after() finished"); });
  }
  await new Promise(resolve => setTimeout(resolve, 1000));
  return new Response("done");
}
