/**
 * @file The developer docs' SDK snippets and packaged examples run as written.
 * Every TypeScript block (but the webhook handler) and every
 * `node` command on the quickstart and the TypeScript SDK page runs with Node,
 * against this SDK built as `pnpm add` leaves it. Each page must send exactly
 * the requests listed below, path, query, body and `If-Match` included, so a
 * write that never happens or sends another value fails. The local stand-in
 * API also refuses an unknown route or query name, a missing required header,
 * and a body with an unknown or missing field, going by the committed OpenAPI
 * contract; it answers made-up records. The app's database test runs these
 * pages' shell commands and the webhook handler against the real routes. App
 * code may not use this package, so the SDK half lives here. The public source
 * repository has no developer docs, so these tests skip there.
 */
import { spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";

const SDK_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const REPO_ROOT = path.resolve(SDK_ROOT, "../..");
const DOCS = path.join(REPO_ROOT, "docs/developer");
const OPENAPI = path.join(REPO_ROOT, "docs/api/openapi.v1.yaml");
const PERSON_ID = "7k3m9q2vx6rt";
const TIME_OFF_ID = "time_off_example";

const PERSON = `/api/v1/people/${PERSON_ID}`;
const TIME_OFF = `/api/v1/time-off/${TIME_OFF_ID}`;
const FIRST_CALL = "GET /api/v1/people?limit=10";
const ALL_PEOPLE = "GET /api/v1/people?limit=50";

/**
 * What each page's SDK blocks send, in order. The stand-in's validator for a
 * record is its path, so `If-Match` shows which read a write was based on. A
 * new or changed example is listed here.
 */
const SENT: [page: string, requests: string[]][] = [
  // The snippet, then the two packaged examples. Safe writes are shell
  // commands, which the app test runs.
  ["quickstart.mdx", [FIRST_CALL, FIRST_CALL, ALL_PEOPLE]],
  [
    "typescript-sdk.mdx",
    [
      FIRST_CALL,
      FIRST_CALL,
      // Pagination carries on from the first call's snippet.
      FIRST_CALL,
      ALL_PEOPLE,
      ALL_PEOPLE,
      `GET ${PERSON}`,
      `PATCH ${PERSON} If-Match "${PERSON}" {"preferred_name":"Addie"}`,
      `GET ${TIME_OFF}`,
      `POST ${TIME_OFF}/approve If-Match "${TIME_OFF}"`,
    ],
  ],
];

type Schema = {
  $ref?: string;
  properties?: Record<string, unknown>;
  required?: string[];
  additionalProperties?: unknown;
};
type Operation = {
  parameters?: { name: string; in: string; required?: boolean }[];
  requestBody?: { content?: { "application/json"?: { schema?: Schema } } };
};
type Contract = {
  paths: Record<string, Record<string, Operation>>;
  components?: { schemas?: Record<string, Schema> };
};

/** Why the contract would refuse this request; empty when it would not. */
function contractProblems(
  contract: Contract,
  request: { method: string; url: URL; headers: Record<string, unknown>; body: string },
): string[] {
  if (!request.url.pathname.startsWith("/api/v1/")) {
    return [`${request.url.pathname} is not under /api/v1`];
  }
  const pathname = request.url.pathname.slice("/api/v1".length);
  const found = Object.entries(contract.paths)
    // Literal segments win over parameters.
    .sort(([left], [right]) => left.split("{").length - right.split("{").length)
    .find(([template]) =>
      new RegExp(`^${template.replace(/\{[^}]+\}/gu, "[^/]+")}$`, "u").test(pathname),
    );
  const operation = found?.[1][request.method.toLowerCase()];
  if (!operation) return [`no ${request.method} ${pathname} in the contract`];

  const problems: string[] = [];
  const parameters = operation.parameters ?? [];
  for (const name of request.url.searchParams.keys()) {
    if (!parameters.some((entry) => entry.in === "query" && entry.name === name)) {
      problems.push(`unknown query parameter ${name}`);
    }
  }
  for (const entry of parameters) {
    if (entry.in === "header" && entry.required && !request.headers[entry.name.toLowerCase()]) {
      problems.push(`missing header ${entry.name}`);
    }
  }
  let schema = operation.requestBody?.content?.["application/json"]?.schema;
  if (schema?.$ref) schema = contract.components?.schemas?.[schema.$ref.split("/").at(-1)!];
  const body = request.body ? (JSON.parse(request.body) as Record<string, unknown>) : {};
  for (const field of Object.keys(body)) {
    if (!schema?.properties?.[field]) problems.push(`unknown body field ${field}`);
  }
  for (const field of schema?.required ?? []) {
    if (!(field in body)) problems.push(`missing body field ${field}`);
  }
  return problems;
}

function docsBlocks(markdown: string) {
  return [...markdown.matchAll(/^```(\S*)\n([\s\S]*?)^```$/gmu)].map((match) => ({
    lang: match[1]!,
    code: match[2]!,
    saveAs: /Save this as `([^`]+)`[^`]*$/u.exec(markdown.slice(0, match.index))?.[1],
  }));
}

describe.skipIf(!existsSync(DOCS))("developer docs SDK snippets", () => {
  let contract: Contract;
  let server: Server;
  let origin = "";
  let directory = "";
  const requests: { line: string; problems: string[] }[] = [];

  beforeAll(async () => {
    contract = parse(readFileSync(OPENAPI, "utf8")) as Contract;
    server = createServer((incoming, outgoing) => {
      let body = "";
      incoming.on("data", (chunk) => (body += String(chunk)));
      incoming.on("end", () => {
        const url = new URL(incoming.url ?? "/", origin);
        const method = incoming.method ?? "GET";
        const problems = contractProblems(contract, {
          method,
          url,
          headers: incoming.headers,
          body,
        });
        const ifMatch = incoming.headers["if-match"];
        const line = [
          `${method} ${url.pathname}${url.search}`,
          ifMatch ? `If-Match ${String(ifMatch)}` : "",
          body,
        ]
          .filter(Boolean)
          .join(" ");
        requests.push({ line, problems });
        outgoing.writeHead(problems.length ? 400 : 200, {
          "Content-Type": "application/json",
          "HollyHR-Resource-ETag": `"${url.pathname}"`,
        });
        const isList = /\/people$/u.test(url.pathname);
        outgoing.end(
          JSON.stringify(
            problems.length
              ? { error: { code: "invalid_request", message: problems.join("; ") } }
              : { data: isList ? [{ id: PERSON_ID }] : { id: PERSON_ID }, pagination: {} },
          ),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    // `node_modules/@hollyhr/api-client`, built from this source.
    directory = mkdtempSync(path.join(tmpdir(), "hollyhr-sdk-docs-"));
    const target = path.join(directory, "node_modules/@hollyhr/api-client");
    mkdirSync(path.join(target, "dist/generated"), { recursive: true });
    cpSync(path.join(SDK_ROOT, "package.json"), path.join(target, "package.json"));
    cpSync(path.join(SDK_ROOT, "examples"), path.join(target, "examples"), { recursive: true });
    for (const file of ["index", "generated/operations"]) {
      const compiled = ts.transpileModule(
        readFileSync(path.join(SDK_ROOT, "src", `${file}.ts`), "utf8"),
        { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } },
      );
      writeFileSync(path.join(target, "dist", `${file}.js`), compiled.outputText);
    }
  });

  afterAll(() => {
    server?.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  /** Asynchronous, so the child can call the server in this process. */
  const run = (command: string, args: string[], env: Record<string, string>) =>
    new Promise<{ status: number | null; output: string }>((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: directory,
        env: { ...env, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` } as never,
        timeout: 60_000,
      });
      let output = "";
      child.stdout.on("data", (chunk) => (output += String(chunk)));
      child.stderr.on("data", (chunk) => (output += String(chunk)));
      child.once("error", reject);
      child.once("close", (status) => resolve({ status, output }));
    });

  it("refuses what the contract refuses", () => {
    const refused = contractProblems(contract, {
      method: "PATCH",
      url: new URL(`${origin}/api/v1/people/${PERSON_ID}`),
      headers: { "idempotency-key": "idem_example" },
      body: JSON.stringify({ job_title: "People Lead" }),
    });
    expect(refused).toEqual(["missing header If-Match", "unknown body field job_title"]);
  });

  it.each(SENT)(
    "%s: every SDK snippet and example runs as written",
    async (page, expected) => {
      const env: Record<string, string> = {};
      let firstSnippet = "";
      const start = requests.length;
      for (const block of docsBlocks(readFileSync(path.join(DOCS, page), "utf8"))) {
        // The reader's own values: their origin, key and the ids they paste.
        const code = block.code
          .replace(/https:\/\/(?:\{workspace\}|sandbox|app)\.hollyhr\.com/gu, origin)
          .replace(/(HOLLYHR_TIME_OFF_ID=)"paste [^"\n]*"/gu, `$1"${TIME_OFF_ID}"`)
          .replace(/"paste [^"\n]*"/gu, `"${PERSON_ID}"`);
        if (block.lang === "bash") {
          for (const [, name, value] of code.matchAll(/^export (HOLLYHR_\w+)="([^"]*)"/gmu)) {
            env[name!] = value!;
          }
        }
        const isNodeCommand = block.lang === "bash" && /^node /mu.test(code);
        // Every TypeScript block runs, except the webhook handler: it needs no
        // SDK, and the app test calls it with a real signature.
        const isSnippet = block.lang === "ts" && !code.includes("export async function POST");
        if (!isNodeCommand && !isSnippet) continue;
        if (isSnippet && block.saveAs) {
          writeFileSync(path.join(directory, block.saveAs), code);
          continue;
        }
        let result;
        const before = requests.length;
        if (isNodeCommand) {
          result = await run("bash", ["-euc", code], env);
        } else {
          // A snippet without an import carries on from the page's first one.
          const source = code.includes("import ") ? code : `${firstSnippet}\n${code}`;
          firstSnippet ||= code;
          writeFileSync(path.join(directory, "snippet.mts"), source);
          result = await run(process.execPath, ["snippet.mts"], env);
        }
        expect(result.status, `${page}:\n${code}\n${result.output}`).toBe(0);
        expect(requests.slice(before).flatMap((request) => request.problems)).toEqual([]);
      }
      expect(requests.slice(start).map((request) => request.line)).toEqual(expected);
    },
    120_000,
  );
});
