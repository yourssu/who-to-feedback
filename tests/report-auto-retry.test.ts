import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTestEnv } from "./test-harness.ts";

const FAILED_REPORTS_QUERY = "generation_status = 'FAILED' ORDER BY id ASC";
const STALE_TIMESTAMP = "2020-01-01T00:00:00.000Z";

async function setUpFailedReport() {
  const harness = createTestEnv();
  const { db, request } = harness;

  const setupRes = await request("/api/auth/setup", {
    method: "POST",
    body: {
      username: "admin",
      email: "admin@example.com",
      password: "password1234",
    },
  });
  assert.equal(setupRes.status, 201);
  const adminCookie = setupRes.headers.get("set-cookie")!.split(";")[0];

  db.rawDb.exec(`
    INSERT INTO members (id, name, email, created_at, updated_at)
    VALUES (1, '김철수', 'chulsoo@example.com', '${STALE_TIMESTAMP}', '${STALE_TIMESTAMP}');
    INSERT INTO cycles (id, title, status, start_at, end_at, created_at, updated_at)
    VALUES (1, '재시도 테스트', 'COMPLETED', '2020-01-01T00:00:00.000Z', '2020-02-01T00:00:00.000Z',
            '${STALE_TIMESTAMP}', '${STALE_TIMESTAMP}');
    INSERT INTO reports (id, cycle_id, reviewee_id, revision, generation_status, approval_status,
                         error_message, created_at, updated_at)
    VALUES (1, 1, 1, 3, 'FAILED', 'NEEDS_REVIEW', 'renderer down',
            '${STALE_TIMESTAMP}', '${STALE_TIMESTAMP}');
  `);

  return { ...harness, adminCookie };
}

function readReport(db: ReturnType<typeof createTestEnv>["db"]) {
  const row = db.rawDb
    .prepare("SELECT revision, generation_status FROM reports WHERE id = 1")
    .get() as { revision: number; generation_status: string };
  return { revision: row.revision, generation_status: row.generation_status };
}

function runAfterFailedReportsRead(
  db: ReturnType<typeof createTestEnv>["db"],
  concurrentSql: string,
): void {
  const originalPrepare = db.prepare.bind(db);
  db.prepare = (query: string) => {
    const statement = originalPrepare(query);
    if (!query.includes(FAILED_REPORTS_QUERY)) {
      return statement;
    }
    const originalBind = statement.bind.bind(statement);
    statement.bind = (...values: unknown[]) => {
      const bound = originalBind(...values);
      const originalAll = bound.all.bind(bound);
      bound.all = async <T>() => {
        const result = await originalAll<T>();
        db.rawDb.exec(concurrentSql);
        return result;
      };
      return bound;
    };
    return statement;
  };
}

describe("Failed report auto-retry on report list", () => {
  it("enqueues exactly one job with the next revision", async () => {
    const { db, queuedMessages, request, adminCookie } =
      await setUpFailedReport();

    const res = await request("/api/admin/cycles/1/reports", {
      cookie: adminCookie,
    });

    assert.equal(res.status, 200);
    assert.deepEqual(queuedMessages, [
      {
        job_type: "GENERATE_REPORT",
        cycle_id: 1,
        reviewee_id: 1,
        report_id: 1,
        revision: 4,
      },
    ]);
    assert.deepEqual(readReport(db), {
      revision: 4,
      generation_status: "PENDING",
    });
  });

  it("does not enqueue again when another request already claimed the retry", async () => {
    const { db, queuedMessages, request, adminCookie } =
      await setUpFailedReport();
    runAfterFailedReportsRead(
      db,
      "UPDATE reports SET revision = 4, generation_status = 'PENDING' WHERE id = 1",
    );

    const res = await request("/api/admin/cycles/1/reports", {
      cookie: adminCookie,
    });

    assert.equal(res.status, 200);
    assert.equal(queuedMessages.length, 0);
    assert.deepEqual(readReport(db), {
      revision: 4,
      generation_status: "PENDING",
    });
  });

  it("does not reuse a revision when the report failed again at a newer revision", async () => {
    const { db, queuedMessages, request, adminCookie } =
      await setUpFailedReport();
    runAfterFailedReportsRead(
      db,
      "UPDATE reports SET revision = 4 WHERE id = 1",
    );

    const res = await request("/api/admin/cycles/1/reports", {
      cookie: adminCookie,
    });

    assert.equal(res.status, 200);
    assert.equal(queuedMessages.length, 0);
    assert.deepEqual(readReport(db), {
      revision: 4,
      generation_status: "FAILED",
    });
  });
});
