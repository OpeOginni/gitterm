/** Remembered across an OAuth round trip so the callback page can return the user here. */
const RETURN_TO_KEY = "gitterm:return-to";

export function rememberReturnTo(path: string) {
  sessionStorage.setItem(RETURN_TO_KEY, path);
}

/** The remembered dashboard path, cleared once read. */
export function takeReturnTo(): string | null {
  const path = sessionStorage.getItem(RETURN_TO_KEY);
  sessionStorage.removeItem(RETURN_TO_KEY);
  return path === "/dashboard" || path?.startsWith("/dashboard/") ? path : null;
}
