import { NextResponse, type NextRequest } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { buildCsp, newNonce } from "@/lib/security-headers";

// 1. Strict per-request CSP with a nonce (Next applies the nonce to its own
//    scripts by reading the CSP from the request headers).
// 2. Refreshes the Supabase session cookie on every page request, so Server
//    Components (which can't write cookies) always see a valid session.
export async function proxy(request: NextRequest) {
  const csp = buildCsp({
    nonce: newNonce(),
    dev: process.env.NODE_ENV === "development",
    https: new URL(process.env.NEXT_PUBLIC_SITE_URL || request.url).protocol === "https:",
    supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL!,
  });
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("Content-Security-Policy", csp);
  const next = () => NextResponse.next({ request: { headers: requestHeaders } });

  let response = next();

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet, headers) {
          for (const { name, value } of cookiesToSet) request.cookies.set(name, value);
          requestHeaders.set("cookie", request.cookies.toString());
          response = next();
          for (const { name, value, options } of cookiesToSet) response.cookies.set(name, value, options);
          // Responses that set auth cookies must never be cached and served to someone else.
          for (const [key, value] of Object.entries(headers ?? {})) response.headers.set(key, value);
        },
      },
    },
  );

  // Validates the JWT and refreshes it if needed. Don't put code between
  // client creation and this call.
  await supabase.auth.getClaims();
  response.headers.set("Content-Security-Policy", csp);
  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)"],
};
