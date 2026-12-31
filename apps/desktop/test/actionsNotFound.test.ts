import { test } from "node:test";
import assert from "node:assert/strict";
import { listRuns, setVariable } from "../src/main/github/actions";
import { GitHubNotFound } from "../src/main/githubErrors";
import { isExpectedError } from "../src/main/expectedError";
import type { GitHubClient } from "../src/main/githubClient";

// GitHub's 404 says "Not Found" in its own words. Two callers have an answer
// for it, and both used to miss it.

const gone = () => Promise.reject(new GitHubNotFound("Not Found"));

test("a new Actions variable is created when GitHub does not have it yet", async () => {
  const sent: string[] = [];
  const client = {
    requestBody: (method: string, path: string) => {
      sent.push(`${method} ${path}`);
      return method === "PATCH" ? gone() : Promise.resolve(undefined);
    },
  } as unknown as GitHubClient;
  const r = await setVariable(client, "acme", "widget", { name: "REGION", value: "eu" });
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(sent, [
    "PATCH /repos/acme/widget/actions/variables/REGION",
    "POST /repos/acme/widget/actions/variables",
  ]);
});

test("runs of a deleted workflow, or a repository out of sight, are said and not a crash (report #130)", async () => {
  const client = { requestPagedKey: gone } as unknown as GitHubClient;
  const said = async (filter?: { workflowId: number }) => {
    const e = await listRuns(client, "acme", "widget", filter as never).then(() => undefined, (x: Error) => x);
    assert.ok(e && isExpectedError(e), String(e));
    return e.message;
  };
  assert.match(await said({ workflowId: 7 }), /workflow no longer exists/);
  assert.match(await said(), /acme\/widget/);
});
