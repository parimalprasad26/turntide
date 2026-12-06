import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";

// The deployment's owner is the first account created on it: the person who
// deployed and logged in first. (Only Spotify-allowlisted accounts can exist.)
export async function isDeploymentOwner(userId: string): Promise<boolean> {
  try {
    const { data, error } = await createAdminClient().auth.admin.listUsers({ perPage: 1000 });
    if (error || !data.users.length) return false;
    const first = data.users.reduce((a, b) => (new Date(a.created_at) <= new Date(b.created_at) ? a : b));
    return first.id === userId;
  } catch {
    return false; // fail closed
  }
}
