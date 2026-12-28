import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/main.js";
import { CLI_VERSION } from "../src/version.js";

class MemoryWriter {
  chunks: string[] = [];

  write(chunk: string) {
    this.chunks.push(String(chunk));
  }

  toString() {
    return this.chunks.join("");
  }
}

function createMallaryFetch(baseUrl: string): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : String(input.url || "");
    if (raw.startsWith("https://mallary.ai")) {
      const url = new URL(raw);
      return fetch(`${baseUrl}${url.pathname}${url.search}`, init);
    }
    return fetch(input as RequestInfo, init);
  };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function withServer(
  handler: (
    req: IncomingMessage,
    res: ServerResponse,
    state: { requests: Array<{ method: string; url: string; body: string }> },
    body: string
  ) => Promise<void> | void,
  run: (baseUrl: string, state: { requests: Array<{ method: string; url: string; body: string }> }) => Promise<void>
) {
  const state = { requests: [] as Array<{ method: string; url: string; body: string }> };
  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    state.requests.push({
      method: String(req.method || ""),
      url: String(req.url || ""),
      body,
    });
    await handler(req, res, state, body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Unable to resolve test server address");
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await run(baseUrl, state);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (!dir) continue;
    await import("node:fs/promises").then((fs) => fs.rm(dir, { recursive: true, force: true }));
  }
});

async function makeTempFile(name: string, content: string | Buffer) {
  const dir = await mkdtemp(path.join(tmpdir(), "mallary-cli-"));
  tempDirs.push(dir);
  const filePath = path.join(dir, name);
  await writeFile(filePath, content);
  return filePath;
}

describe("mallary cli", () => {
  it("prints the package version", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    const code = await runCli(["--version"], { stdout, stderr });
    expect(code).toBe(0);
    expect(stdout.toString().trim()).toBe(CLI_VERSION);
    expect(CLI_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(stderr.toString()).toBe("");
  });

  it("prints health in json mode", async () => {
    await withServer(
      async (req, res) => {
        if (req.url === "/health") {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.statusCode = 404;
        res.end("not found");
      },
      async (baseUrl) => {
        const stdout = new MemoryWriter();
        const stderr = new MemoryWriter();
        const code = await runCli(["health", "--json"], { stdout, stderr, fetch: createMallaryFetch(baseUrl) });
        expect(code).toBe(0);
        expect(JSON.parse(stdout.toString())).toEqual({ ok: true });
        expect(stderr.toString()).toBe("");
      }
    );
  });

  it("adds normalized CLI and OpenClaw attribution headers", async () => {
    let requestHeaders = new Headers();
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    const code = await runCli(["health", "--json"], {
      stdout,
      stderr,
      env: { OPENCLAW_SHELL: "exec" },
      fetch: async (_input, init) => {
        requestHeaders = new Headers(init?.headers);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    expect(code).toBe(0);
    expect(requestHeaders.get("x-mallary-client")).toBe("cli");
    expect(requestHeaders.get("x-mallary-client-name")).toBe("Mallary CLI");
    expect(requestHeaders.get("x-mallary-client-version")).toBe(CLI_VERSION);
    expect(requestHeaders.get("x-mallary-harness")).toBe("OpenClaw");
    expect(requestHeaders.has("x-mallary-harness-version")).toBe(false);
  });

  it("requires OAuth or MALLARY_API_KEY for authenticated commands", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    const code = await runCli(["posts", "list", "--json"], {
      stdout,
      stderr,
      env: {},
      oauthCredentialPath: () => path.join(tmpdir(), `mallary-cli-no-auth-${process.pid}-${Date.now()}.json`),
    });
    expect(code).toBe(1);
    expect(JSON.parse(stdout.toString())).toEqual({
      ok: false,
      error: {
        http_status: 0,
        code: "authentication_required",
        message:
          "Authenticate with `mallary auth login`, or set MALLARY_API_KEY through a secure environment or secret manager.",
      },
    });
  });

  it("rejects mutually exclusive posts create file and flag modes", async () => {
    const payloadPath = await makeTempFile("post.json", JSON.stringify({ message: "Hello", platforms: ["facebook"] }));
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    const code = await runCli(["posts", "create", "--file", payloadPath, "--message", "Hello again"], {
      stdout,
      stderr,
      env: { MALLARY_API_KEY: "test" },
    });
    expect(code).toBe(1);
    expect(stderr.toString()).toContain("--file cannot be combined");
  });

  it("gets the full scheduled post and its edit revision", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    const calls: string[] = [];
    const code = await runCli(["posts", "get", "123", "--profile-id", "profile-a", "--json"], {
      stdout,
      stderr,
      env: { MALLARY_API_KEY: "test" },
      fetch: async (input) => {
        const url = new URL(String(input));
        calls.push(`${url.pathname}${url.search}`);
        return new Response(JSON.stringify({ status: "ok", data: {
          id: 123, batch_id: "batch-1", revision: 2, editable: true,
          profile_id: "profile-a", platforms: ["instagram"], message: "Original",
          scheduled_at: "2026-10-15T14:00:00.000Z",
        } }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    expect(code).toBe(0);
    expect(calls).toEqual(["/api/v1/posts/123?profile_id=profile-a"]);
    expect(JSON.parse(stdout.toString()).data.revision).toBe(2);
    expect(stderr.toString()).toBe("");
  });

  it("edits the complete destination set and target profile with a revision", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    const code = await runCli([
      "posts", "edit", "123", "--message", "Updated",
      "--target-profile-id", "profile-b", "--platform", "instagram", "--platform", "linkedin",
      "--expected-revision", "2", "--json",
    ], {
      stdout,
      stderr,
      env: { MALLARY_API_KEY: "test" },
      fetch: async (input, init) => {
        const url = new URL(String(input));
        calls.push({ method: String(init?.method), path: `${url.pathname}${url.search}`, body: init?.body ? JSON.parse(String(init.body)) : null });
        const data = url.pathname === "/api/v1/platforms"
          ? { posting_ready: ["instagram", "linkedin"] }
          : url.pathname === "/api/v1/posts/123" && init?.method === "PATCH"
            ? { id: 123, revision: 3, profile_id: "profile-b", platforms: ["instagram", "linkedin"], scheduled_at: "2026-10-15T14:00:00.000Z" }
            : { id: 123, batch_id: "batch-1", revision: 2, editable: true, profile_id: "profile-a", platforms: ["facebook"], message: "Original" };
        return new Response(JSON.stringify({ status: "ok", data }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    expect(code).toBe(0);
    expect(calls.map((call) => [call.method, call.path])).toEqual([
      ["GET", "/api/v1/posts/123"],
      ["GET", "/api/v1/platforms?profile_id=profile-b"],
      ["PATCH", "/api/v1/posts/123?profile_id=profile-a"],
    ]);
    expect(calls[2].body).toEqual({
      expected_revision: 2,
      message: "Updated",
      destinations: { profile_id: "profile-b", platforms: ["instagram", "linkedin"] },
    });
    expect(JSON.parse(stdout.toString()).data.revision).toBe(3);
    expect(stderr.toString()).toBe("");
  });

  it("stops an edit before sending a write when its expected revision is stale", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    const methods: string[] = [];
    const code = await runCli([
      "posts", "edit", "123", "--message", "Updated", "--expected-revision", "1", "--json",
    ], {
      stdout,
      stderr,
      env: { MALLARY_API_KEY: "test" },
      fetch: async (_input, init) => {
        methods.push(String(init?.method));
        return new Response(JSON.stringify({ status: "ok", data: {
          id: 123, revision: 2, editable: true, profile_id: "profile-a", platforms: ["instagram"],
        } }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    expect(code).toBe(1);
    expect(methods).toEqual(["GET"]);
    expect(JSON.parse(stdout.toString()).error.code).toBe("post_edit_conflict");
  });

  it("explains the Facebook AI flag without requiring login", async () => {
    const stdout = new MemoryWriter();
    expect(await runCli(["posts", "create", "--help"], { stdout, stderr: new MemoryWriter(), env: {} })).toBe(0);
    expect(stdout.toString()).toContain("--facebook-ai-generated");
  });

  it.each(["flags", "file"])("sends the Facebook photo disclosure only to Facebook using %s", async mode => {
    const url = "https://files.mallary.ai/uploads/15/ai.png";
    const platform_options = { facebook: { post_type: "feed", is_ai_generated: true } };
    const input = { message: "Illustration", platforms: ["facebook", "instagram"], media: [{ url }], platform_options };
    const args = mode === "file" ? ["--file", await makeTempFile("photo.json", JSON.stringify(input))]
      : ["--message", input.message, "--platform", "facebook", "--platform", "instagram", "--media", url, "--facebook-ai-generated"];
    let posted;
    const code = await runCli(["posts", "create", ...args], {
      stdout: new MemoryWriter(), stderr: new MemoryWriter(), env: { MALLARY_API_KEY: "test" },
      fetch: async (_, init) => {
        posted = JSON.parse(String(init?.body));
        return Response.json({ status: "queued", batch_id: "photo-batch", jobs: [] });
      },
    });
    expect(code).toBe(0);
    expect(posted).toMatchObject({ platform_options, media: [{ url }] });
    expect(Object.keys((posted as any).platform_options)).toEqual(["facebook"]);
  });

  it.each([
    ["--platform", "instagram", "--media", "a.png"],
    ["--platform", "facebook", "--post-type", "story", "--media", "a.jpg"],
    ["--platform", "facebook", "--media", "a.mov"],
    ["--platform", "facebook"],
    ["--file", "payload.json"],
  ])("rejects invalid Facebook AI label flags before uploading (%#)", async (...args) => {
    let sent = false;
    const code = await runCli(["posts", "create", "--facebook-ai-generated", ...args,
      ...(args.includes("--file") ? [] : ["--message", "Photo"])], {
      stdout: new MemoryWriter(), stderr: new MemoryWriter(), env: { MALLARY_API_KEY: "test" },
      fetch: async () => { sent = true; throw new Error("Unexpected request"); },
    });
    expect(code).toBe(1);
    expect(sent).toBe(false);
  });

  it("applies one requested post type to every compatible platform", async () => {
    let postedBody = "";
    await withServer(
      async (req, res, _state, body) => {
        if (req.url === "/api/v1/post" && req.method === "POST") {
          postedBody = body;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ status: "queued", batch_id: "story-batch", jobs: [] }));
          return;
        }
        res.statusCode = 404;
        res.end("not found");
      },
      async (baseUrl) => {
        const stdout = new MemoryWriter();
        const stderr = new MemoryWriter();
        const code = await runCli(
          [
            "posts",
            "create",
            "--message",
            "Story update",
            "--platform",
            "facebook",
            "--platform",
            "instagram",
            "--post-type",
            "story",
            "--json",
          ],
          {
            stdout,
            stderr,
            env: { MALLARY_API_KEY: "test" },
            fetch: createMallaryFetch(baseUrl),
          }
        );

        expect(code).toBe(0);
        expect(JSON.parse(postedBody)).toEqual({
          message: "Story update",
          platforms: ["facebook", "instagram"],
          platform_options: {
            facebook: { post_type: "story" },
            instagram: { post_type: "story" },
          },
        });
        expect(stderr.toString()).toBe("");
      }
    );
  });

  it("rejects a post type that a selected platform cannot use before sending a request", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    let requestSent = false;
    const code = await runCli(
      [
        "posts",
        "create",
        "--message",
        "Not a Story",
        "--platform",
        "youtube",
        "--post-type",
        "story",
      ],
      {
        stdout,
        stderr,
        env: { MALLARY_API_KEY: "test" },
        fetch: async () => {
          requestSent = true;
          return new Response("unexpected request", { status: 500 });
        },
      }
    );

    expect(code).toBe(1);
    expect(requestSent).toBe(false);
    expect(stderr.toString()).toContain('Post type "story" is not supported by youtube');
    expect(stderr.toString()).toContain("regular, shorts");
  });

  it("shows selectable post types during read-only platform discovery", async () => {
    await withServer(
      async (req, res) => {
        if (req.url === "/api/v1/platforms" && req.method === "GET") {
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              status: "ok",
              data: {
                connected: ["instagram"],
                counts: { connected: 1, supported: 2 },
                platforms: [
                  {
                    platform: "instagram",
                    connected: true,
                    post_types: ["feed", "story", "reel", "carousel"],
                    post_type_selection: "explicit",
                  },
                  {
                    platform: "bluesky",
                    connected: false,
                    post_types: [],
                    post_type_selection: "automatic",
                  },
                ],
              },
            })
          );
          return;
        }
        res.statusCode = 404;
        res.end("not found");
      },
      async (baseUrl) => {
        const stdout = new MemoryWriter();
        const stderr = new MemoryWriter();
        const code = await runCli(["platforms", "list"], {
          stdout,
          stderr,
          env: { MALLARY_API_KEY: "test" },
          fetch: createMallaryFetch(baseUrl),
        });

        expect(code).toBe(0);
        expect(stdout.toString()).toContain("instagram: connected; post types: feed, story, reel, carousel");
        expect(stdout.toString()).toContain(
          "bluesky: not connected; format selected automatically from content and media"
        );
        expect(stderr.toString()).toBe("");
      }
    );
  });

  it.each([undefined, "AbC123xYz90"])("links empty platform results to the Platforms page without a profile parameter (%s)", async (profileId) => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    const requests: string[] = [];
    const code = await runCli(["platforms", "list", ...(profileId ? ["--profile-id", profileId] : [])], {
      stdout, stderr, env: { MALLARY_API_KEY: "test" },
      fetch: async (input, init) => {
        requests.push(String(input));
        expect(init?.method).toBe("GET");
        return Response.json({ status: "ok", data: { connected: [], counts: { supported: 10 }, platforms: [] } });
      },
    });
    const query = profileId ? `?profile_id=${profileId}` : "";
    expect(code).toBe(0);
    expect(stdout.toString()).toContain("Connect a social account: https://mallary.ai/platforms\n");
    expect(stdout.toString()).not.toContain("profile_id=");
    expect(requests).toEqual([`https://mallary.ai/api/v1/platforms${query}`]);
    expect(stderr.toString()).toBe("");
  });

  it("keeps empty platform JSON unchanged without opening a browser", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    const response = { status: "ok", data: { connected: [], counts: { supported: 10 }, platforms: [] } };
    let requests = 0;
    const code = await runCli(["platforms", "list", "--json"], {
      stdout, stderr, env: { MALLARY_API_KEY: "test" },
      fetch: async () => { requests++; return Response.json(response); },
    });
    expect(code).toBe(0);
    expect(JSON.parse(stdout.toString())).toEqual(response);
    expect(requests).toBe(1);
    expect(stderr.toString()).toBe("");
  });

  it("uploads local files end-to-end", async () => {
    const filePath = await makeTempFile("hello.txt", "hello world");
    let uploaded = "";

    await withServer(
      async (req, res, _state, body) => {
        if (req.url === "/api/v1/upload" && req.method === "POST") {
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              uploadUrl: `${new URL(`http://127.0.0.1`).origin}/upload/1`,
              mediaUrl: "https://files.mallary.ai/hello.txt",
              storageKey: "uploads/hello.txt",
              contentType: "application/octet-stream",
              headers: { "content-type": "application/octet-stream" },
            }).replace("http://127.0.0.1", `http://127.0.0.1:${(res.socket.address() as any).port}`)
          );
          return;
        }
        if (req.url === "/upload/1" && req.method === "PUT") {
          uploaded = body;
          res.statusCode = 200;
          res.end("");
          return;
        }
        res.statusCode = 404;
        res.end("not found");
      },
      async (baseUrl) => {
        const stdout = new MemoryWriter();
        const stderr = new MemoryWriter();
        const code = await runCli(["upload", filePath, "--json"], {
          stdout,
          stderr,
          env: { MALLARY_API_KEY: "test" },
          fetch: createMallaryFetch(baseUrl),
        });
        expect(code).toBe(0);
        expect(uploaded).toBe("hello world");
        const payload = JSON.parse(stdout.toString());
        expect(payload.ok).toBe(true);
        expect(payload.uploads[0].media_url).toBe("https://files.mallary.ai/hello.txt");
        expect(stderr.toString()).toBe("");
      }
    );
  });

  it("prints platform post IDs and URLs from post and job responses", async () => {
    await withServer(
      async (req, res) => {
        if (req.url === "/api/v1/post" && req.method === "POST") {
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              status: "queued",
              batch_id: "batch-links",
              jobs: [
                {
                  platform: "facebook",
                  jobId: "123",
                  platform_post_id: "page_123",
                  platform_post_url: "https://www.facebook.com/page/posts/123",
                },
              ],
              warnings: [
                {
                  platform: "youtube",
                  code: "youtube_shorts_thumbnail_display_not_verifiable",
                  severity: "warning",
                  message: "YouTube may not show this thumbnail on Shorts surfaces.",
                },
              ],
            })
          );
          return;
        }
        if (req.url === "/api/v1/jobs/123" && req.method === "GET") {
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              status: "ok",
              data: {
                job: {
                  id: "123",
                  platform: "facebook",
                  status: "completed",
                  attemptsMade: 1,
                  platform_post_id: "page_123",
                  platform_post_url: "https://www.facebook.com/page/posts/123",
                },
              },
            })
          );
          return;
        }
        res.statusCode = 404;
        res.end("not found");
      },
      async (baseUrl) => {
        const env = { MALLARY_API_KEY: "test" };
        const fetch = createMallaryFetch(baseUrl);

        const createOut = new MemoryWriter();
        expect(
          await runCli(["posts", "create", "--message", "Hello", "--platform", "facebook"], {
            stdout: createOut,
            stderr: new MemoryWriter(),
            env,
            fetch,
          })
        ).toBe(0);
        expect(createOut.toString()).toContain("Post ID: page_123");
        expect(createOut.toString()).toContain("Post URL: https://www.facebook.com/page/posts/123");
        expect(createOut.toString()).toContain("Warnings:");
        expect(createOut.toString()).toContain("YouTube may not show this thumbnail on Shorts surfaces.");

        const jobOut = new MemoryWriter();
        expect(await runCli(["jobs", "get", "123"], { stdout: jobOut, stderr: new MemoryWriter(), env, fetch })).toBe(0);
        expect(jobOut.toString()).toContain("Post ID: page_123");
        expect(jobOut.toString()).toContain("Post URL: https://www.facebook.com/page/posts/123");
      }
    );
  });

  it("preserves profile connection guidance from failed post requests", async () => {
    await withServer(
      async (req, res) => {
        if (req.url === "/api/v1/post" && req.method === "POST") {
          res.statusCode = 409;
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              status: "error",
              error: {
                code: "platform_not_connected_to_profile",
                message: 'Instagram is not connected to profile "Default" (DfProfile7). No post was created.',
                details: {
                  profile: { id: "DfProfile7", name: "Default", selection: "default" },
                  missing_platforms: ["instagram"],
                  suggested_profiles: [
                    { profile_id: "Business22", name: "Business" },
                  ],
                },
              },
            })
          );
          return;
        }
        res.statusCode = 404;
        res.end("not found");
      },
      async (baseUrl) => {
        const stdout = new MemoryWriter();
        const code = await runCli(
          ["posts", "create", "--message", "Hello", "--platform", "instagram", "--json"],
          {
            stdout,
            stderr: new MemoryWriter(),
            env: { MALLARY_API_KEY: "test" },
            fetch: createMallaryFetch(baseUrl),
          }
        );

        expect(code).toBe(2);
        expect(JSON.parse(stdout.toString())).toEqual({
          ok: false,
          error: {
            http_status: 409,
            code: "platform_not_connected_to_profile",
            message: 'Instagram is not connected to profile "Default" (DfProfile7). No post was created.',
            details: {
              profile: { id: "DfProfile7", name: "Default", selection: "default" },
              missing_platforms: ["instagram"],
              suggested_profiles: [
                { profile_id: "Business22", name: "Business" },
              ],
            },
          },
        });
      }
    );
  });

  it("fails when the upload PUT request fails", async () => {
    const filePath = await makeTempFile("broken.txt", "oops");

    await withServer(
      async (req, res) => {
        if (req.url === "/api/v1/upload" && req.method === "POST") {
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              uploadUrl: `${new URL(`http://127.0.0.1`).origin}/upload/1`,
              mediaUrl: "https://files.mallary.ai/broken.txt",
              storageKey: "uploads/broken.txt",
              contentType: "application/octet-stream",
            }).replace("http://127.0.0.1", `http://127.0.0.1:${(res.socket.address() as any).port}`)
          );
          return;
        }
        if (req.url === "/upload/1" && req.method === "PUT") {
          res.statusCode = 500;
          res.end("boom");
          return;
        }
        res.statusCode = 404;
        res.end("not found");
      },
      async (baseUrl) => {
        const stdout = new MemoryWriter();
        const stderr = new MemoryWriter();
        const code = await runCli(["upload", filePath, "--json"], {
          stdout,
          stderr,
          env: { MALLARY_API_KEY: "test" },
          fetch: createMallaryFetch(baseUrl),
        });
        expect(code).toBe(2);
        const payload = JSON.parse(stdout.toString());
        expect(payload.ok).toBe(false);
        expect(payload.error.code).toBe("upload_failed");
      }
    );
  });

  it("creates posts with local media uploads and emits convenience json", async () => {
    const filePath = await makeTempFile("photo.jpg", "binary-data");
    let postedBody = "";

    await withServer(
      async (req, res, _state, body) => {
        if (req.url === "/api/v1/upload" && req.method === "POST") {
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              uploadUrl: `${new URL(`http://127.0.0.1`).origin}/upload/photo`,
              mediaUrl: "https://files.mallary.ai/photo.jpg",
              storageKey: "uploads/photo.jpg",
              contentType: "image/jpeg",
              headers: { "content-type": "image/jpeg" },
            }).replace("http://127.0.0.1", `http://127.0.0.1:${(res.socket.address() as any).port}`)
          );
          return;
        }
        if (req.url === "/upload/photo" && req.method === "PUT") {
          res.statusCode = 200;
          res.end("");
          return;
        }
        if (req.url === "/api/v1/post" && req.method === "POST") {
          postedBody = body;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ status: "queued", batch_id: "batch-1", jobs: [{ platform: "facebook", jobId: "123" }] }));
          return;
        }
        res.statusCode = 404;
        res.end("not found");
      },
      async (baseUrl) => {
        const stdout = new MemoryWriter();
        const stderr = new MemoryWriter();
        const code = await runCli(
          ["posts", "create", "--message", "Hello", "--platform", "facebook", "--media", filePath, "--json"],
          {
            stdout,
            stderr,
            env: { MALLARY_API_KEY: "test" },
            fetch: createMallaryFetch(baseUrl),
          }
        );
        expect(code).toBe(0);
        expect(JSON.parse(postedBody)).toEqual({
          message: "Hello",
          platforms: ["facebook"],
          media: [{ url: "https://files.mallary.ai/photo.jpg" }],
        });
        const payload = JSON.parse(stdout.toString());
        expect(payload.ok).toBe(true);
        expect(payload.uploads).toHaveLength(1);
        expect(payload.response.batch_id).toBe("batch-1");
      }
    );
  });

  it("creates posts with a local video thumbnail upload in flag mode", async () => {
    const videoPath = await makeTempFile("video.mp4", "video-data");
    const thumbnailPath = await makeTempFile("cover.jpg", "cover-data");
    let uploadCount = 0;
    let postedBody = "";

    await withServer(
      async (req, res, _state, body) => {
        if (req.url === "/api/v1/upload" && req.method === "POST") {
          uploadCount += 1;
          const isThumbnail = body.includes("cover.jpg");
          const slug = isThumbnail ? "cover" : "video";
          const contentType = isThumbnail ? "image/jpeg" : "video/mp4";
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              uploadUrl: `${new URL(`http://127.0.0.1`).origin}/upload/${slug}`,
              mediaUrl: `https://files.mallary.ai/${slug}.${isThumbnail ? "jpg" : "mp4"}`,
              storageKey: `uploads/${slug}`,
              contentType,
              headers: { "content-type": contentType },
            }).replace("http://127.0.0.1", `http://127.0.0.1:${(res.socket.address() as any).port}`)
          );
          return;
        }
        if ((req.url === "/upload/video" || req.url === "/upload/cover") && req.method === "PUT") {
          res.statusCode = 200;
          res.end("");
          return;
        }
        if (req.url === "/api/v1/post" && req.method === "POST") {
          postedBody = body;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ status: "queued", batch_id: "batch-thumb", jobs: [{ platform: "youtube", jobId: "123" }] }));
          return;
        }
        res.statusCode = 404;
        res.end("not found");
      },
      async (baseUrl) => {
        const stdout = new MemoryWriter();
        const stderr = new MemoryWriter();
        const code = await runCli(
          [
            "posts",
            "create",
            "--message",
            "Hello",
            "--platform",
            "youtube",
            "--media",
            videoPath,
            "--thumbnail",
            thumbnailPath,
            "--json",
          ],
          {
            stdout,
            stderr,
            env: { MALLARY_API_KEY: "test" },
            fetch: createMallaryFetch(baseUrl),
          }
        );
        expect(code).toBe(0);
        expect(uploadCount).toBe(2);
        expect(JSON.parse(postedBody)).toEqual({
          message: "Hello",
          platforms: ["youtube"],
          media: [{ url: "https://files.mallary.ai/video.mp4", thumbnail_url: "https://files.mallary.ai/cover.jpg" }],
        });
        const payload = JSON.parse(stdout.toString());
        expect(payload.uploads).toHaveLength(2);
        expect(stderr.toString()).toBe("");
      }
    );
  });

  it("passes scheduled timezone fields through in flag mode", async () => {
    let postedBody = "";

    await withServer(
      async (req, res, _state, body) => {
        if (req.url === "/api/v1/post" && req.method === "POST") {
          postedBody = body;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ status: "queued", batch_id: "batch-2", jobs: [{ platform: "threads", jobId: "987" }] }));
          return;
        }
        res.statusCode = 404;
        res.end("not found");
      },
      async (baseUrl) => {
        const stdout = new MemoryWriter();
        const stderr = new MemoryWriter();
        const code = await runCli(
          [
            "posts",
            "create",
            "--message",
            "Scheduled",
            "--platform",
            "threads",
            "--scheduled-at",
            "2026-04-06T09:30",
            "--scheduled-timezone",
            "America/Los_Angeles",
            "--json",
          ],
          {
            stdout,
            stderr,
            env: { MALLARY_API_KEY: "test" },
            fetch: createMallaryFetch(baseUrl),
          }
        );
        expect(code).toBe(0);
        expect(JSON.parse(postedBody)).toEqual({
          message: "Scheduled",
          platforms: ["threads"],
          scheduled_at: "2026-04-06T09:30",
          scheduled_timezone: "America/Los_Angeles",
        });
      }
    );
  });

  it("rejects scheduled timezone without scheduled-at", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    const code = await runCli(
      [
        "posts",
        "create",
        "--message",
        "Hello",
        "--platform",
        "facebook",
        "--scheduled-timezone",
        "America/New_York",
      ],
      {
        stdout,
        stderr,
        env: { MALLARY_API_KEY: "test" },
      }
    );

    expect(code).toBe(1);
    expect(stderr.toString()).toContain("--scheduled-timezone requires --scheduled-at");
  });

  it("rejects external media URLs in flag mode", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    const code = await runCli(
      [
        "posts",
        "create",
        "--message",
        "Hello",
        "--platform",
        "facebook",
        "--media",
        "https://example.com/photo.jpg",
        "--json",
      ],
      {
        stdout,
        stderr,
        env: { MALLARY_API_KEY: "test" },
      }
    );
    expect(code).toBe(1);
    expect(JSON.parse(stdout.toString())).toEqual({
      ok: false,
      error: {
        http_status: 0,
        code: "external_media_url_not_allowed",
        message:
          "External media URLs are not allowed. Upload media to Mallary first so it is hosted on files.mallary.ai.",
      },
    });
  });

  it("allows existing Mallary-hosted media URLs in file mode", async () => {
    const payloadPath = await makeTempFile(
      "post.json",
      JSON.stringify({
        message: "Hello",
        platforms: ["facebook"],
        media: [{ url: "https://files.mallary.ai/uploads/photo.jpg" }],
      })
    );
    let postedBody = "";

    await withServer(
      async (req, res, _state, body) => {
        if (req.url === "/api/v1/post" && req.method === "POST") {
          postedBody = body;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ status: "queued", batch_id: "batch-cdn", jobs: [{ platform: "facebook", jobId: "321" }] }));
          return;
        }
        res.statusCode = 404;
        res.end("not found");
      },
      async (baseUrl) => {
        const stdout = new MemoryWriter();
        const stderr = new MemoryWriter();
        const code = await runCli(["posts", "create", "--file", payloadPath, "--json"], {
          stdout,
          stderr,
          env: { MALLARY_API_KEY: "test" },
          fetch: createMallaryFetch(baseUrl),
        });
        expect(code).toBe(0);
        expect(JSON.parse(postedBody)).toEqual({
          message: "Hello",
          platforms: ["facebook"],
          media: [{ url: "https://files.mallary.ai/uploads/photo.jpg" }],
        });
      }
    );
  });

  it("passes platform-specific message overrides through in file mode", async () => {
    const payload = {
      message: "Shared fallback",
      platforms: ["facebook", "x"],
      platform_options: {
        facebook: { message: "Facebook-specific caption" },
        x: { message: "X-specific post" },
      },
    };
    const payloadPath = await makeTempFile("post.json", JSON.stringify(payload));
    let postedBody = "";

    await withServer(
      async (req, res, _state, body) => {
        if (req.url === "/api/v1/post" && req.method === "POST") {
          postedBody = body;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ status: "queued", batch_id: "batch-platform-messages", jobs: [] }));
          return;
        }
        res.statusCode = 404;
        res.end("not found");
      },
      async (baseUrl) => {
        const stdout = new MemoryWriter();
        const stderr = new MemoryWriter();
        const code = await runCli(["posts", "create", "--file", payloadPath, "--json"], {
          stdout,
          stderr,
          env: { MALLARY_API_KEY: "test" },
          fetch: createMallaryFetch(baseUrl),
        });

        expect(code).toBe(0);
        expect(JSON.parse(postedBody)).toEqual(payload);
        expect(stderr.toString()).toBe("");
      }
    );
  });

  it("passes through list posts json unchanged", async () => {
    const responsePayload = {
      status: "ok",
      data: {
        posts: [
          { id: 1, status: "completed", platforms: ["facebook"], message: "Hello", created_at: "2026-03-24T12:00:00Z" },
        ],
      },
    };

    await withServer(
      async (req, res) => {
        if (req.url === "/api/v1/posts" && req.method === "GET") {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(responsePayload));
          return;
        }
        res.statusCode = 404;
        res.end("not found");
      },
      async (baseUrl) => {
        const stdout = new MemoryWriter();
        const stderr = new MemoryWriter();
        const code = await runCli(["posts", "list", "--json"], {
          stdout,
          stderr,
          env: { MALLARY_API_KEY: "test" },
          fetch: createMallaryFetch(baseUrl),
        });
        expect(code).toBe(0);
        expect(JSON.parse(stdout.toString())).toEqual(responsePayload);
      }
    );
  });

  it("lists comments and posts replies through the comments commands", async () => {
    let replyBody = "";

    await withServer(
      async (req, res, _state, body) => {
        const url = new URL(String(req.url || ""), "http://127.0.0.1");
        if (url.pathname === "/api/v1/comments" && req.method === "GET") {
          expect(url.searchParams.get("post_id")).toBe("123");
          expect(url.searchParams.get("platform")).toBe("instagram");
          expect(url.searchParams.get("profile_id")).toBe("brand-1");
          expect(url.searchParams.get("limit")).toBe("25");
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              status: "ok",
              data: {
                post_id: "123",
                platform: "instagram",
                comments: [{ id: "comment-1", text: "Great post", author_username: "reader" }],
              },
            })
          );
          return;
        }
        if (url.pathname === "/api/v1/comments/reply" && req.method === "POST") {
          replyBody = body;
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              status: "ok",
              data: {
                post_id: "123",
                comment_id: "comment-1",
                reply_id: "reply-1",
                platform: "instagram",
              },
            })
          );
          return;
        }
        res.statusCode = 404;
        res.end("not found");
      },
      async (baseUrl) => {
        const env = { MALLARY_API_KEY: "test" };
        const fetch = createMallaryFetch(baseUrl);

        const listOut = new MemoryWriter();
        expect(
          await runCli(
            [
              "comments",
              "list",
              "--post-id",
              "123",
              "--platform",
              "instagram",
              "--profile-id",
              "brand-1",
              "--limit",
              "25",
              "--json",
            ],
            { stdout: listOut, stderr: new MemoryWriter(), env, fetch }
          )
        ).toBe(0);
        expect(JSON.parse(listOut.toString()).data.comments[0].text).toBe("Great post");

        const replyOut = new MemoryWriter();
        expect(
          await runCli(
            [
              "comments",
              "reply",
              "--post-id",
              "123",
              "--comment-id",
              "comment-1",
              "--message",
              "Thanks for reading.",
              "--json",
            ],
            { stdout: replyOut, stderr: new MemoryWriter(), env, fetch }
          )
        ).toBe(0);
        expect(JSON.parse(replyBody)).toEqual({
          post_id: "123",
          comment_id: "comment-1",
          message: "Thanks for reading.",
        });
        expect(JSON.parse(replyOut.toString()).data.reply_id).toBe("reply-1");
      }
    );
  });

  it("shows needs-final-action text for TikTok media upload in posts list and job output", async () => {
    await withServer(
      async (req, res) => {
        if (req.url === "/api/v1/posts" && req.method === "GET") {
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              status: "ok",
              data: {
                posts: [
                  {
                    id: 506,
                    status: "action_required",
                    platforms: ["tiktok"],
                    message: "Hello TikTok",
                    created_at: "2026-04-06T22:38:21Z",
                    results: [
                      {
                        platform: "tiktok",
                        success: false,
                        action_required: {
                          code: "tiktok_complete_publish_required",
                          type: "complete_platform_publish",
                          platform: "tiktok",
                          title: "Needs final action in TikTok",
                          message:
                            "TikTok upload delivered to the creator inbox. The creator must finish editing and posting in TikTok.",
                        },
                      },
                    ],
                  },
                ],
              },
            })
          );
          return;
        }
        if (req.url === "/api/v1/jobs/506" && req.method === "GET") {
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              status: "ok",
              data: {
                job: {
                  id: 506,
                  status: "action_required",
                  attemptsMade: 1,
                  action_required: {
                    code: "tiktok_complete_publish_required",
                    type: "complete_platform_publish",
                    platform: "tiktok",
                    title: "Needs final action in TikTok",
                    message:
                      "TikTok upload delivered to the creator inbox. The creator must finish editing and posting in TikTok.",
                  },
                },
              },
            })
          );
          return;
        }
        res.statusCode = 404;
        res.end("not found");
      },
      async (baseUrl) => {
        const env = { MALLARY_API_KEY: "test" };
        const fetch = createMallaryFetch(baseUrl);

        const postsOut = new MemoryWriter();
        expect(await runCli(["posts", "list"], { stdout: postsOut, stderr: new MemoryWriter(), env, fetch })).toBe(0);
        expect(postsOut.toString()).toContain("Needs final action in TikTok");

        const jobOut = new MemoryWriter();
        expect(await runCli(["jobs", "get", "506"], { stdout: jobOut, stderr: new MemoryWriter(), env, fetch })).toBe(0);
        expect(jobOut.toString()).toContain("Action: Needs final action in TikTok");
      }
    );
  });

  it("attaches a final TikTok post URL through the jobs command", async () => {
    let receivedBody = "";

    await withServer(
      async (req, res, _state, body) => {
        if (req.url === "/api/v1/jobs/506/tiktok/post-url" && req.method === "POST") {
          receivedBody = body;
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              status: "ok",
              data: {
                job_id: 506,
                platform: "tiktok",
                platform_post_id: "7625779234505754638",
                platform_post_url: "https://www.tiktok.com/@mallary/video/7625779234505754638",
                analytics_refresh: "queued",
              },
            })
          );
          return;
        }
        res.statusCode = 404;
        res.end("not found");
      },
      async (baseUrl) => {
        const stdout = new MemoryWriter();
        const stderr = new MemoryWriter();
        const code = await runCli(
          [
            "jobs",
            "attach-tiktok-url",
            "506",
            "--url",
            "https://www.tiktok.com/@mallary/video/7625779234505754638",
          ],
          {
            stdout,
            stderr,
            env: { MALLARY_API_KEY: "test" },
            fetch: createMallaryFetch(baseUrl),
          }
        );
        expect(code).toBe(0);
        expect(JSON.parse(receivedBody)).toEqual({
          post_url: "https://www.tiktok.com/@mallary/video/7625779234505754638",
        });
        expect(stdout.toString()).toContain("Updated TikTok job 506.");
        expect(stdout.toString()).toContain("Analytics refresh queued.");
        expect(stderr.toString()).toBe("");
      }
    );
  });

  it("updates settings from a JSON file", async () => {
    const settingsFile = await makeTempFile("settings.json", JSON.stringify({ business_name: "Mallary" }));
    let receivedBody = "";

    await withServer(
      async (req, res, _state, body) => {
        if (req.url === "/api/v1/settings" && req.method === "POST") {
          receivedBody = body;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ status: "ok", data: { business_name: "Mallary" } }));
          return;
        }
        res.statusCode = 404;
        res.end("not found");
      },
      async (baseUrl) => {
        const stdout = new MemoryWriter();
        const stderr = new MemoryWriter();
        const code = await runCli(["settings", "update", "--file", settingsFile, "--json"], {
          stdout,
          stderr,
          env: { MALLARY_API_KEY: "test" },
          fetch: createMallaryFetch(baseUrl),
        });
        expect(code).toBe(0);
        expect(JSON.parse(receivedBody)).toEqual({ business_name: "Mallary" });
        expect(JSON.parse(stdout.toString())).toEqual({ status: "ok", data: { business_name: "Mallary" } });
      }
    );
  });

  it("passes profile ids through profile-scoped commands", async () => {
    const settingsFile = await makeTempFile("settings.json", JSON.stringify({ business_name: "Mallary" }));
    const seen: Record<string, unknown> = {};
    const profileId = "AbC123xYz90";

    await withServer(
      async (req, res, _state, body) => {
        const url = new URL(String(req.url || "/"), "http://mallary.test");
        res.setHeader("content-type", "application/json");

        if (url.pathname === "/api/v1/post" && req.method === "POST") {
          seen.postCreate = JSON.parse(body);
          res.end(JSON.stringify({ status: "queued", batch_id: "profile-batch", jobs: [] }));
          return;
        }
        if (url.pathname === "/api/v1/posts" && req.method === "GET") {
          seen.postsListProfile = url.searchParams.get("profile_id");
          res.end(JSON.stringify({ status: "ok", data: { posts: [] } }));
          return;
        }
        if (url.pathname === "/api/v1/analytics" && req.method === "GET") {
          seen.analyticsProfile = url.searchParams.get("profile_id");
          seen.analyticsPost = url.searchParams.get("post_id");
          res.end(JSON.stringify({ status: "ok", data: { analytics: [] } }));
          return;
        }
        if (url.pathname === "/api/v1/audience" && req.method === "GET") {
          seen.audienceProfile = url.searchParams.get("profile_id");
          res.end(JSON.stringify({ status: "ok", data: { audience: [] } }));
          return;
        }
        if (url.pathname === "/api/v1/settings" && req.method === "GET") {
          seen.settingsGetProfile = url.searchParams.get("profile_id");
          res.end(JSON.stringify({ status: "ok", data: { business_name: "Mallary" } }));
          return;
        }
        if (url.pathname === "/api/v1/settings" && req.method === "POST") {
          seen.settingsUpdate = JSON.parse(body);
          res.end(JSON.stringify({ status: "ok", data: { business_name: "Mallary" } }));
          return;
        }
        if (url.pathname === "/api/v1/platforms" && req.method === "GET") {
          seen.platformsListProfile = url.searchParams.get("profile_id");
          res.end(JSON.stringify({ status: "ok", data: { platforms: [], connected: [], disconnected: [] } }));
          return;
        }
        if (url.pathname === "/api/v1/profiles" && req.method === "GET") {
          seen.profilesList = true;
          res.end(JSON.stringify({ status: "ok", data: { profiles: [{ id: profileId, name: "Default", is_default: true, connected_platforms: [] }] } }));
          return;
        }
        if (url.pathname === "/api/v1/disconnect" && req.method === "POST") {
          seen.disconnect = JSON.parse(body);
          res.end(JSON.stringify({ status: "ok", platform: "facebook" }));
          return;
        }

        res.statusCode = 404;
        res.end(JSON.stringify({ error: "not found" }));
      },
      async (baseUrl) => {
        const env = { MALLARY_API_KEY: "test" };
        const fetch = createMallaryFetch(baseUrl);

        expect(
          await runCli(["posts", "create", "--message", "Hello", "--platform", "facebook", "--profile-id", profileId, "--json"], {
            stdout: new MemoryWriter(),
            stderr: new MemoryWriter(),
            env,
            fetch,
          })
        ).toBe(0);
        expect(
          await runCli(["posts", "list", "--profile-id", profileId, "--json"], {
            stdout: new MemoryWriter(),
            stderr: new MemoryWriter(),
            env,
            fetch,
          })
        ).toBe(0);
        expect(
          await runCli(["analytics", "list", "--post-id", "99", "--profile-id", profileId, "--json"], {
            stdout: new MemoryWriter(),
            stderr: new MemoryWriter(),
            env,
            fetch,
          })
        ).toBe(0);
        expect(
          await runCli(["audience", "list", "--profile-id", profileId, "--json"], {
            stdout: new MemoryWriter(),
            stderr: new MemoryWriter(),
            env,
            fetch,
          })
        ).toBe(0);
        expect(
          await runCli(["settings", "get", "--profile-id", profileId, "--json"], {
            stdout: new MemoryWriter(),
            stderr: new MemoryWriter(),
            env,
            fetch,
          })
        ).toBe(0);
        expect(
          await runCli(["settings", "update", "--file", settingsFile, "--profile-id", profileId, "--json"], {
            stdout: new MemoryWriter(),
            stderr: new MemoryWriter(),
            env,
            fetch,
          })
        ).toBe(0);
        expect(
          await runCli(["platforms", "list", "--profile-id", profileId, "--json"], {
            stdout: new MemoryWriter(),
            stderr: new MemoryWriter(),
            env,
            fetch,
          })
        ).toBe(0);
        expect(
          await runCli(["profiles", "list", "--json"], {
            stdout: new MemoryWriter(),
            stderr: new MemoryWriter(),
            env,
            fetch,
          })
        ).toBe(0);
        expect(
          await runCli(["platforms", "disconnect", "facebook", "--profile-id", profileId, "--json"], {
            stdout: new MemoryWriter(),
            stderr: new MemoryWriter(),
            env,
            fetch,
          })
        ).toBe(0);
      }
    );

    expect(seen.postCreate).toEqual({ message: "Hello", platforms: ["facebook"], profile_id: profileId });
    expect(seen.postsListProfile).toBe(profileId);
    expect(seen.analyticsProfile).toBe(profileId);
    expect(seen.analyticsPost).toBe("99");
    expect(seen.audienceProfile).toBe(profileId);
    expect(seen.settingsGetProfile).toBe(profileId);
    expect(seen.settingsUpdate).toEqual({ business_name: "Mallary", profile_id: profileId });
    expect(seen.platformsListProfile).toBe(profileId);
    expect(seen.profilesList).toBe(true);
    expect(seen.disconnect).toEqual({ platform: "facebook", profile_id: profileId });
  });

  it("requests the current month by default and preserves an unreported Shorts count", async () => {
    const requests: string[] = [];
    await withServer(async (req, res) => {
      requests.push(String(req.url));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ status: "ok", data: {
        start_date: "2026-12-01", end_date: "2026-12-15", shorts_to_long_form_views: null,
        sources: [{ source: "SHORTS", content_type: "SHORTS", views: 99 }],
      } }));
    }, async (baseUrl) => {
      for (const json of [false, true]) {
        const stdout = new MemoryWriter();
        const code = await runCli(["analytics", "youtube-traffic", ...(json ? ["--json"] : [])],
          { stdout, stderr: new MemoryWriter(), env: { MALLARY_API_KEY: "test" }, fetch: createMallaryFetch(baseUrl) });
        expect(code).toBe(0);
        if (json) expect(JSON.parse(stdout.toString()).data.shorts_to_long_form_views).toBeNull();
        else expect(stdout.toString()).toContain("Long-form views from Shorts links: Not reported");
      }
    });
    expect(requests).toEqual(Array(2).fill("/api/v1/analytics/youtube-traffic"));
  });

  it("reads YouTube traffic for a profile and destination and preserves zero", async () => {
    let request = "";
    await withServer(async (req, res) => {
      request = String(req.url);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ status: "ok", data: {
        start_date: "2025-11-01", end_date: "2025-11-30", shorts_to_long_form_views: 0,
        sources: [{ source: "WATCH_WITH", content_type: "VIDEO_ON_DEMAND", views: 7 }],
      } }));
    }, async (baseUrl) => {
      const stdout = new MemoryWriter();
      const code = await runCli(["analytics", "youtube-traffic", "--profile-id", "ProfileABC",
        "--start-date", "2025-11-01", "--end-date", "2025-11-30", "--video-id", "abcdefgh-_1"],
        { stdout, stderr: new MemoryWriter(), env: { MALLARY_API_KEY: "test" }, fetch: createMallaryFetch(baseUrl) });
      expect(code).toBe(0);
      expect(stdout.toString()).toContain("Long-form views from Shorts links: 0");
      expect(stdout.toString()).toContain("WATCH_WITH | VIDEO_ON_DEMAND | 7 views");
    });
    expect(request).toBe("/api/v1/analytics/youtube-traffic?profile_id=ProfileABC&start_date=2025-11-01&end_date=2025-11-30&video_id=abcdefgh-_1");
  });

  it("pages all analytics posts with filters and a continuation cursor", async () => {
    let query: URLSearchParams | null = null;
    await withServer(
      async (req, res) => {
        const url = new URL(String(req.url || "/"), "http://mallary.test");
        if (url.pathname !== "/api/v1/analytics/posts" || req.method !== "GET") {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: "not found" }));
          return;
        }
        query = url.searchParams;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({
          status: "ok",
          data: {
            items: [{ id: "batch:123", title: "Launch", platforms: ["x"], views: 12 }],
            total: 101,
            next_cursor: "next-page",
          },
        }));
      },
      async (baseUrl) => {
        const stdout = new MemoryWriter();
        const exitCode = await runCli(
          ["analytics", "posts", "--profile-id", "AbC123xYz90", "--start-date", "2026-01-01", "--end-date", "2026-09-29", "--platform", "x", "--sort", "views", "--limit", "25", "--cursor", "first-page"],
          { stdout, stderr: new MemoryWriter(), env: { MALLARY_API_KEY: "test" }, fetch: createMallaryFetch(baseUrl) }
        );
        expect(exitCode).toBe(0);
        expect(stdout.toString()).toContain("Found 1 of 101 post(s).");
        expect(stdout.toString()).toContain("Next cursor: next-page");
      }
    );
    expect(query?.get("profile_id")).toBe("AbC123xYz90");
    expect(query?.get("start_date")).toBe("2026-01-01");
    expect(query?.get("end_date")).toBe("2026-09-29");
    expect(query?.get("platform")).toBe("x");
    expect(query?.get("sort")).toBe("views");
    expect(query?.get("limit")).toBe("25");
    expect(query?.get("cursor")).toBe("first-page");
  });

  it("covers analytics, jobs, disconnect, and webhook commands", async () => {
    await withServer(
      async (req, res) => {
        if (req.url === "/api/v1/analytics?post_id=42" && req.method === "GET") {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ status: "ok", data: { analytics: [{ post_id: 42, platform: "instagram", views: 12 }] } }));
          return;
        }
        if (req.url === "/api/v1/audience" && req.method === "GET") {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({
            status: "ok",
            data: {
              audience: [
                { platform: "youtube", label: "YouTube", account: { username: "mallary" }, metric: "subscribers", count: 1234, status: "available" },
                { platform: "linkedin", label: "LinkedIn", account: { username: "mallary" }, metric: "followers", count: null, status: "permission_required" },
              ],
            },
          }));
          return;
        }
        if (req.url === "/api/v1/jobs/123" && req.method === "GET") {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ status: "ok", data: { job: { id: 123, status: "completed" } } }));
          return;
        }
        if (req.url === "/api/v1/platforms" && req.method === "GET") {
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              status: "ok",
              data: {
                platforms: [
                  { platform: "x", connected: true },
                  { platform: "facebook", connected: false },
                  { platform: "instagram", connected: true },
                ],
                connected: ["x", "instagram"],
                disconnected: ["facebook"],
                counts: { connected: 2, supported: 3 },
              },
            })
          );
          return;
        }
        if (req.url === "/api/v1/disconnect" && req.method === "POST") {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ status: "ok", platform: "facebook" }));
          return;
        }
        if (req.url === "/api/v1/webhooks" && req.method === "GET") {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify([{ id: 7, url: "https://example.com/hook", events: ["post.published"], active: true }]));
          return;
        }
        if (req.url === "/api/v1/webhooks" && req.method === "POST") {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ id: 8, url: "https://example.com/hook", events: ["post.failed"] }));
          return;
        }
        if (req.url === "/api/v1/webhooks/8" && req.method === "DELETE") {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ status: "ok" }));
          return;
        }
        res.statusCode = 404;
        res.end("not found");
      },
      async (baseUrl) => {
        const env = { MALLARY_API_KEY: "test" };
        const fetch = createMallaryFetch(baseUrl);

        const analyticsOut = new MemoryWriter();
        expect(await runCli(["analytics", "list", "--post-id", "42", "--json"], { stdout: analyticsOut, stderr: new MemoryWriter(), env, fetch })).toBe(0);
        expect(JSON.parse(analyticsOut.toString()).data.analytics[0].views).toBe(12);

        const audienceOut = new MemoryWriter();
        expect(await runCli(["audience", "list"], { stdout: audienceOut, stderr: new MemoryWriter(), env, fetch })).toBe(0);
        expect(audienceOut.toString()).toContain("YouTube @mallary: 1,234 subscribers");
        expect(audienceOut.toString()).toContain("LinkedIn @mallary: permission_required");

        const jobOut = new MemoryWriter();
        expect(await runCli(["jobs", "get", "123", "--json"], { stdout: jobOut, stderr: new MemoryWriter(), env, fetch })).toBe(0);
        expect(JSON.parse(jobOut.toString()).data.job.status).toBe("completed");

        const platformsOut = new MemoryWriter();
        expect(await runCli(["platforms", "list", "--json"], { stdout: platformsOut, stderr: new MemoryWriter(), env, fetch })).toBe(0);
        expect(JSON.parse(platformsOut.toString()).data.connected).toEqual(["x", "instagram"]);

        const disconnectOut = new MemoryWriter();
        expect(await runCli(["platforms", "disconnect", "facebook", "--json"], { stdout: disconnectOut, stderr: new MemoryWriter(), env, fetch })).toBe(0);
        expect(JSON.parse(disconnectOut.toString()).platform).toBe("facebook");

        const webhooksListOut = new MemoryWriter();
        expect(await runCli(["webhooks", "list", "--json"], { stdout: webhooksListOut, stderr: new MemoryWriter(), env, fetch })).toBe(0);
        expect(JSON.parse(webhooksListOut.toString())[0].id).toBe(7);

        const webhooksCreateOut = new MemoryWriter();
        expect(
          await runCli(
            ["webhooks", "create", "--url", "https://example.com/hook", "--event", "post.failed", "--json"],
            { stdout: webhooksCreateOut, stderr: new MemoryWriter(), env, fetch }
          )
        ).toBe(0);
        expect(JSON.parse(webhooksCreateOut.toString()).id).toBe(8);

        const webhooksDeleteOut = new MemoryWriter();
        expect(await runCli(["webhooks", "delete", "8", "--json"], { stdout: webhooksDeleteOut, stderr: new MemoryWriter(), env, fetch })).toBe(0);
        expect(JSON.parse(webhooksDeleteOut.toString()).status).toBe("ok");
      }
    );
  });
});
