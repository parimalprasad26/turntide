import { ImageResponse } from "next/og";
import { BrandMark } from "@/lib/brand-icon";

// /pwa-icon/192 and /pwa-icon/512 for the web app manifest (Android install).
const SIZES = [192, 512] as const;

export function generateStaticParams() {
  return SIZES.map((size) => ({ size: String(size) }));
}

export async function GET(_request: Request, ctx: RouteContext<"/pwa-icon/[size]">) {
  const size = Number((await ctx.params).size);
  if (!SIZES.includes(size as (typeof SIZES)[number])) return new Response("Not found", { status: 404 });
  return new ImageResponse(<BrandMark size={size} />, { width: size, height: size });
}
