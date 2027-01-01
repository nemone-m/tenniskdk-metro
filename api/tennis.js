// Vercel Serverless Function: Tennis Club Monthly KDK (Upstash Redis REST)
// No npm dependencies required — uses Node built-in fetch.
// Env vars: UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN
//           (or legacy KV_REST_API_URL / KV_REST_API_TOKEN)
// Optional: ADMIN_PIN (defaults to "4321")

const REDIS_KEY = "tennis_kdk_v1";

function getRedisConfig() {
  const url = (
    process.env.UPSTASH_REDIS_REST_URL ||
    process.env.KV_REST_API_URL ||
    ""
  ).replace(/\/+$/, "");
  const token =
    process.env.UPSTASH_REDIS_REST_TOKEN ||
    process.env.KV_REST_API_TOKEN ||
    "";
  return { url, token };
}

function getAdminPin() {
  return String(process.env.ADMIN_PIN || "4321").trim();
}

function nowKstString() {
  const d = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return (
    d.getUTCFullYear() +
    "-" +
    pad(d.getUTCMonth() + 1) +
    "-" +
    pad(d.getUTCDate()) +
    " " +
    pad(d.getUTCHours()) +
    ":" +
    pad(d.getUTCMinutes()) +
    ":" +
    pad(d.getUTCSeconds())
  );
}

async function redisCommand(command) {
  const { url, token } = getRedisConfig();
  if (!url || !token) {
    const err = new Error("Redis environment variables are not configured.");
    err.code = "missing_redis_env";
    throw err;
  }
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(command),
  });
  if (!resp.ok) {
    const text = await resp.text();
    const err = new Error("Redis request failed: " + resp.status + " " + text);
    err.code = "redis_error";
    throw err;
  }
  const data = await resp.json();
  if (data && data.error) {
    const err = new Error("Redis error: " + data.error);
    err.code = "redis_error";
    throw err;
  }
  return data ? data.result : null;
}

async function loadTournaments() {
  const raw = await redisCommand(["GET", REDIS_KEY]);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

async function saveTournaments(list) {
  await redisCommand(["SET", REDIS_KEY, JSON.stringify(list)]);
}

function getLatestUpdated(list) {
  let latest = "";
  for (const t of list) {
    if (t && t.updatedAt && t.updatedAt > latest) latest = t.updatedAt;
  }
  return latest;
}

function setNoCache(res) {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
}

function readJsonBody(req) {
  if (!req.body) return {};
  if (typeof req.body === "string") {
    try {
      return JSON.parse(req.body);
    } catch (e) {
      return {};
    }
  }
  return req.body;
}

function sanitizeTournament(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id || "").trim();
  if (!id) return null;
  const title = String(raw.title || "").trim().slice(0, 120);
  const date = String(raw.date || "").trim().slice(0, 20);
  const rawText = String(raw.rawMemberText || "").slice(0, 10000);
  const groups = Array.isArray(raw.groups) ? raw.groups : [];
  return {
    id,
    title: title || "테니스 월례대회",
    date: date || nowKstString().slice(0, 10),
    rawMemberText: rawText,
    groups,
    createdAt: raw.createdAt || nowKstString(),
    updatedAt: nowKstString(),
  };
}

module.exports = async function handler(req, res) {
  setNoCache(res);

  if (req.method === "OPTIONS") {
    res.setHeader("Allow", "GET, POST, OPTIONS");
    return res.status(200).json({ ok: true });
  }

  const { url, token } = getRedisConfig();
  if (!url || !token) {
    return res.status(503).json({
      ok: false,
      error: "missing_redis_env",
      message: "Upstash Redis 환경변수가 연결되지 않았습니다.",
    });
  }

  try {
    if (req.method === "GET") {
      const list = await loadTournaments();
      return res.status(200).json({
        ok: true,
        storage: "upstash_redis",
        key: REDIS_KEY,
        tournaments: list,
        last_updated: getLatestUpdated(list),
      });
    }

    if (req.method !== "POST") {
      res.setHeader("Allow", "GET, POST, OPTIONS");
      return res.status(405).json({ ok: false, error: "method_not_allowed" });
    }

    const body = readJsonBody(req);
    const action = String(body.action || "").trim();
    const pin = String(body.pin || "").trim();
    const adminPin = getAdminPin();

    if (action === "verify_pin") {
      if (pin !== adminPin) {
        return res.status(403).json({
          ok: false,
          error: "invalid_pin",
          message: "관리자 비밀번호가 일치하지 않습니다.",
        });
      }
      return res.status(200).json({ ok: true });
    }

    const list = await loadTournaments();
    const ts = nowKstString();

    if (action === "upsert_tournament") {
      const clean = sanitizeTournament(body.tournament);
      if (!clean) {
        return res.status(400).json({ ok: false, error: "invalid_tournament" });
      }
      const idx = list.findIndex((t) => t && t.id === clean.id);
      if (idx >= 0) {
        const hasCompletedGroup =
          Array.isArray(list[idx].groups) &&
          list[idx].groups.some((g) => g && g.status === "completed");
        if (hasCompletedGroup && body.requireAdmin && pin !== adminPin) {
          return res.status(403).json({
            ok: false,
            error: "locked",
            message: "종료된 조가 있어 관리자 비밀번호가 필요합니다.",
          });
        }
        list[idx] = { ...clean, createdAt: list[idx].createdAt || clean.createdAt, updatedAt: ts };
      } else {
        list.unshift(clean);
      }
      await saveTournaments(list);
      return res.status(200).json({
        ok: true,
        tournament: idx >= 0 ? list[idx] : clean,
        tournaments: list,
        last_updated: ts,
      });
    }

    if (action === "save_group_score") {
      const tid = String(body.tournamentId || "").trim();
      const gid = String(body.groupId || "").trim();
      const matchIndex = parseInt(body.matchIndex, 10);
      const tIdx = list.findIndex((t) => t && t.id === tid);
      if (tIdx < 0) return res.status(404).json({ ok: false, error: "tournament_not_found" });
      const group = (list[tIdx].groups || []).find((g) => g && g.id === gid);
      if (!group) return res.status(404).json({ ok: false, error: "group_not_found" });
      if (group.status === "completed" && pin !== adminPin) {
        return res.status(403).json({
          ok: false,
          error: "locked",
          message: "종료된 조의 점수 수정은 관리자 비밀번호가 필요합니다.",
        });
      }
      if (!Array.isArray(group.matches) || matchIndex < 0 || matchIndex >= group.matches.length) {
        return res.status(400).json({ ok: false, error: "invalid_match_index" });
      }
      const s1Raw = body.score1;
      const s2Raw = body.score2;
      const s1 = s1Raw === "" || s1Raw === null || s1Raw === undefined ? "" : Math.max(0, parseInt(s1Raw, 10) || 0);
      const s2 = s2Raw === "" || s2Raw === null || s2Raw === undefined ? "" : Math.max(0, parseInt(s2Raw, 10) || 0);
      group.matches[matchIndex].score1 = s1;
      group.matches[matchIndex].score2 = s2;
      if (group.status !== "completed") {
        group.status = group.matches.some((m) => m.score1 !== "" || m.score2 !== "")
          ? "in_progress"
          : "ready";
      }
      list[tIdx].updatedAt = ts;
      await saveTournaments(list);
      return res.status(200).json({
        ok: true,
        tournament: list[tIdx],
        tournaments: list,
        last_updated: ts,
      });
    }

    if (action === "finish_group") {
      const tid = String(body.tournamentId || "").trim();
      const gid = String(body.groupId || "").trim();
      const tIdx = list.findIndex((t) => t && t.id === tid);
      if (tIdx < 0) return res.status(404).json({ ok: false, error: "tournament_not_found" });
      const group = (list[tIdx].groups || []).find((g) => g && g.id === gid);
      if (!group) return res.status(404).json({ ok: false, error: "group_not_found" });
      group.status = "completed";
      list[tIdx].updatedAt = ts;
      await saveTournaments(list);
      return res.status(200).json({
        ok: true,
        tournament: list[tIdx],
        tournaments: list,
        last_updated: ts,
      });
    }

    if (action === "set_group_age_order") {
      const tid = String(body.tournamentId || "").trim();
      const gid = String(body.groupId || "").trim();
      const orders = body.ageOrders && typeof body.ageOrders === "object" ? body.ageOrders : {};
      const tIdx = list.findIndex((t) => t && t.id === tid);
      if (tIdx < 0) return res.status(404).json({ ok: false, error: "tournament_not_found" });
      const group = (list[tIdx].groups || []).find((g) => g && g.id === gid);
      if (!group) return res.status(404).json({ ok: false, error: "group_not_found" });
      for (const p of group.players || []) {
        if (!p || !p.id) continue;
        if (Object.prototype.hasOwnProperty.call(orders, p.id)) {
          const n = parseInt(orders[p.id], 10);
          if (Number.isFinite(n) && n >= 1 && n <= 99) {
            p.ageOrder = n;
          } else {
            delete p.ageOrder;
          }
        }
      }
      list[tIdx].updatedAt = ts;
      await saveTournaments(list);
      return res.status(200).json({
        ok: true,
        tournament: list[tIdx],
        tournaments: list,
        last_updated: ts,
      });
    }

    if (action === "delete_tournament") {
      const tid = String(body.tournamentId || "").trim();
      const tIdx = list.findIndex((t) => t && t.id === tid);
      if (tIdx < 0) return res.status(404).json({ ok: false, error: "tournament_not_found" });
      if (pin !== adminPin) {
        return res.status(403).json({
          ok: false,
          error: "locked",
          message: "월례대회 삭제는 관리자 비밀번호가 필요합니다.",
        });
      }
      list.splice(tIdx, 1);
      await saveTournaments(list);
      return res.status(200).json({
        ok: true,
        tournaments: list,
        last_updated: ts,
      });
    }

    return res.status(400).json({ ok: false, error: "unknown_action" });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: (err && err.code) || "server_error",
      message: (err && err.message) || "서버 오류가 발생했습니다.",
    });
  }
};
