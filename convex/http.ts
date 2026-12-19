import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { internal } from "./_generated/api";

// Stable links for the Monday message: /f/<periodId>/<date>/<kind>.pdf always
// opens the newest PDF of that kind for that day, even after "Make the PDFs
// again" replaces the files. Families get these links in ParentSquare.
const http = httpRouter();

http.route({
  pathPrefix: "/f/",
  method: "GET",
  handler: httpAction(async (ctx, req) => {
    const parts = new URL(req.url).pathname.split("/").filter(Boolean); // ["f", periodId, date, "kind.pdf"]
    const [, periodId, date, file] = parts;
    const kind = (file ?? "").replace(/\.pdf$/, "");
    if (!periodId || !/^\d{4}-\d{2}-\d{2}$/.test(date ?? "") || !["handout", "exemplar", "homework", "homework_key"].includes(kind)) {
      return new Response("Not found", { status: 404 });
    }
    const url = await ctx.runQuery(internal.planning.documentUrl, { periodId, date, kind });
    if (!url) return new Response("This file isn't ready yet. Please check back later.", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    return new Response(null, { status: 302, headers: { Location: url } });
  }),
});

export default http;
