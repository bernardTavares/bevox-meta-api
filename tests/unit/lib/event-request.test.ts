import { describe, expect, it } from "vitest";

import { scrubEventRequest } from "@/lib/event-request.js";

describe("scrubEventRequest", () => {
  it("takes the body and the cookies out of any event, and nothing else", () => {
    const sent = scrubEventRequest({
      type: "transaction",
      transaction: "POST /v1/things",
      request: {
        method: "POST",
        headers: { "content-type": "application/json" },
        data: { text: "not-real" },
        cookies: { a: "b" },
      },
    });
    expect(sent).toEqual({
      type: "transaction",
      transaction: "POST /v1/things",
      request: { method: "POST", headers: { "content-type": "application/json" } },
    });
  });

  it("keeps a header only by name, whatever its case, and an address without its query", () => {
    const sent = scrubEventRequest({
      request: {
        url: "https://api.example.com/callback?code=not-real#part",
        query_string: "code=not-real",
        headers: {
          "X-Request-Id": "r-1",
          Authorization: "Bearer not-real",
          "x-new-key": "not-real",
        },
      },
    });
    expect(sent).toEqual({
      request: { url: "https://api.example.com/callback", headers: { "X-Request-Id": "r-1" } },
    });
  });

  it("does the same to a trace, to its parts and to the steps before an error", () => {
    const fields = (): Record<string, unknown> => ({
      "http.request.header.authorization": "Bearer not-real",
      "http.request.header.cookie.session": "not-real",
      "http.response.header.set_cookie": "not-real",
      "http.request.header.content_type": "application/json",
      "http.client_ip": "192.0.2.7",
      "http.query": "code=not-real",
      "url.full": "https://api.example.com/callback?code=not-real",
      "http.target": "/callback?code=not-real",
      "url.path": "/callback?code=not-real",
      "http.route": "/callback",
      "http.response.status_code": 200,
    });
    const kept = {
      "http.request.header.content_type": "application/json",
      "url.full": "https://api.example.com/callback",
      "http.target": "/callback",
      "url.path": "/callback",
      "http.route": "/callback",
      "http.response.status_code": 200,
    };
    const sent = scrubEventRequest({
      contexts: { trace: { data: fields() } },
      spans: [{ data: fields() }, {}],
      breadcrumbs: [{ data: fields() }, {}],
    });
    expect(sent).toEqual({
      contexts: { trace: { data: kept } },
      spans: [{ data: kept }, {}],
      breadcrumbs: [{ data: kept }, {}],
    });
  });
});
