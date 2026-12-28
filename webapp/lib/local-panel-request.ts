// The Next.js app manages a real phone number. A page on another origin
// must not be able to change its routing with a simple cross-origin POST.
export function localPanelRequest(request: Request) {
  const host = request.headers.get("host");
  if (host !== "localhost:3000" && host !== "127.0.0.1:3000") return false;
  const origin = request.headers.get("origin");
  if (origin && origin !== `http://${host}`) return false;
  if (request.method === "GET") return true;
  return request.method === "POST" && !!origin &&
    request.headers.get("content-type")?.split(";")[0].trim() === "application/json";
}
