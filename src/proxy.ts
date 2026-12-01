import NextAuth, { type NextAuthRequest } from "next-auth";
import { NextResponse, type NextFetchEvent, type NextRequest } from "next/server";
import { rebuildAuthConfig } from "./rebuild/auth-config";
import { isMetadataPreviewPath } from "./rebuild/seo/routes";
const { auth } = NextAuth(rebuildAuthConfig);
const authorizeRoute: (request: NextAuthRequest, event: NextFetchEvent) => NextResponse | undefined = request => {
 const path = request.nextUrl.pathname;
 const publicPage = ["/", "/login", "/register", "/about", "/privacy", "/terms", "/offline", "/og-preview", "/og-preview/render"].includes(path) || path.startsWith("/s/") || path.startsWith("/og/") || isMetadataPreviewPath(path);
 if (!request.auth && !publicPage) {
  const url = new URL("/login", request.nextUrl);
  url.searchParams.set("next", path + request.nextUrl.search);
  return NextResponse.redirect(url);
 }
};
const checkRoute = auth(authorizeRoute);
export async function proxy(request: NextRequest, event: NextFetchEvent) {
 const response = await checkRoute(request, event);
 // A background navigation can finish after sign-out. Keep this cookie check read-only.
 response?.headers.delete("set-cookie");
 return response;
}
export const config = { matcher: ["/((?!api|_next|icons|images|rebuild|sw\\.js|manifest\\.json|.*\\..*).*)"] };
