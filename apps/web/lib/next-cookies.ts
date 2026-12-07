import { jwtVerify } from "jose";
import { cookies } from "next/headers";
import { ADMIN_AUDIENCE, TOKEN_ISSUER, adminCookieName } from "@print/shared/session-constants";
import { quotationAccessCookieName } from "@print/server/lib/quotation-access";

/** Read-only cookie checks for the Next pages. The API (apps/server) issues
 *  and verifies these cookies itself; pages only need to read them. */

function https(): boolean {
  return (process.env.APP_ORIGIN ?? "").startsWith("https://");
}

export async function isAdmin(): Promise<boolean> {
  const secret = process.env.SESSION_SECRET;
  const token = (await cookies()).get(adminCookieName(https()))?.value;
  if (!secret || !token) return false;
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(secret), {
      algorithms: ["HS256"],
      issuer: TOKEN_ISSUER,
      audience: ADMIN_AUDIENCE,
    });
    return (payload as { role?: string }).role === "admin";
  } catch {
    return false;
  }
}

export async function getQuotationAccessCookie(number: string): Promise<string> {
  return (await cookies()).get(quotationAccessCookieName(number))?.value ?? "";
}
