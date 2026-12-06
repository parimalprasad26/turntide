import "server-only";
import { createClient } from "@/lib/supabase/server";

export interface CurrentUser {
  id: string;
  displayName: string;
  avatarUrl: string | null;
  product: string | null;
}

// Verified current user (getClaims validates the JWT), or null when signed out.
export async function getCurrentUser(): Promise<CurrentUser | null> {
  const supabase = await createClient();
  const { data } = await supabase.auth.getClaims();
  const userId = data?.claims?.sub;
  if (!userId) return null;

  const { data: profile } = await supabase
    .from("profiles")
    .select("display_name, avatar_url, product")
    .eq("id", userId)
    .maybeSingle();

  return {
    id: userId,
    displayName: profile?.display_name ?? "Listener",
    avatarUrl: profile?.avatar_url ?? null,
    product: profile?.product ?? null,
  };
}
