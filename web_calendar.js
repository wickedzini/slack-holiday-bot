const crypto = require("crypto");
const { URL } = require("url");
const { createClient } = require("@supabase/supabase-js");

const supabase = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
);

const DEFAULT_ANNUAL_LEAVE_DAYS = 26;

// ── Auth ──────────────────────────────────────────────────────────────────────
const SLACK_CLIENT_ID = process.env.SLACK_CLIENT_ID;
const SLACK_CLIENT_SECRET = process.env.SLACK_CLIENT_SECRET;
const SLACK_TEAM_ID = process.env.SLACK_TEAM_ID;
const WEB_SECRET = process.env.WEB_SECRET || null;           // fallback: simple password
const SESSION_SECRET = process.env.SESSION_SECRET || "change-me-please";
const SESSION_DAYS = 30;
const OAUTH_ENABLED = !!(SLACK_CLIENT_ID && SLACK_CLIENT_SECRET && SLACK_TEAM_ID);
const AUTH_ENABLED = OAUTH_ENABLED || !!WEB_SECRET;

if (!AUTH_ENABLED) {
    console.warn("⚠️  Web calendar has NO authentication configured. Set SLACK_CLIENT_ID/SLACK_CLIENT_SECRET/SLACK_TEAM_ID for Slack OAuth, or WEB_SECRET for simple password auth.");
}

function parseCookies(req) {
    const out = {};
    (req.headers.cookie || "").split(";").forEach((part) => {
        const [k, ...v] = part.trim().split("=");
        if (k) out[decodeURIComponent(k.trim())] = decodeURIComponent(v.join("=").trim());
    });
    return out;
}

function signSession(payload) {
    const b64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const sig = crypto.createHmac("sha256", SESSION_SECRET).update(b64).digest("base64url");
    return `${b64}.${sig}`;
}

function verifySession(token) {
    if (!token) return null;
    const dot = token.lastIndexOf(".");
    if (dot < 0) return null;
    const b64 = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expected = crypto.createHmac("sha256", SESSION_SECRET).update(b64).digest("base64url");
    try {
        if (!crypto.timingSafeEqual(Buffer.from(sig, "base64url"), Buffer.from(expected, "base64url"))) return null;
        const payload = JSON.parse(Buffer.from(b64, "base64url").toString());
        if (payload.exp < Date.now()) return null;
        return payload;
    } catch { return null; }
}

function getSession(req) {
    if (!AUTH_ENABLED) return null; // block access — no auth configured
    return verifySession(parseCookies(req)["wb_session"]);
}

function setSessionCookie(res, userId, isManager) {
    const exp = Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000;
    const token = signSession({ userId, isManager, exp });
    res.setHeader("Set-Cookie", `wb_session=${token}; Path=/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; SameSite=Lax`);
}

function renderLoginPage(error) {
    return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Login · Team Leave</title>
<style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:Inter,sans-serif;background:#F7F7F7;display:flex;align-items:center;justify-content:center;min-height:100vh}
.box{background:#fff;border-radius:12px;padding:40px;width:320px;box-shadow:0 2px 12px rgba(0,0,0,.08)}
h1{font-size:18px;font-weight:700;margin-bottom:6px}p{font-size:13px;color:#777;margin-bottom:24px}
input{width:100%;padding:10px 12px;border:1px solid #E0E0E0;border-radius:8px;font-size:14px;margin-bottom:12px}
button{width:100%;padding:10px;background:#111;color:#fff;border:none;border-radius:8px;font-size:14px;font-weight:600;cursor:pointer}
.err{color:#c0392b;font-size:13px;margin-bottom:12px}</style></head>
<body><div class="box"><h1>Team Leave</h1><p>Enter the access password to continue.</p>
${error ? `<div class="err">${error}</div>` : ""}
<form method="POST" action="/login"><input type="password" name="secret" placeholder="Password" autofocus>
<button type="submit">Continue</button></form></div></body></html>`;
}

async function handleLoginPost(req, res) {
    try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = new URLSearchParams(Buffer.concat(chunks).toString());
        const provided = body.get("secret") || "";
        const secret = WEB_SECRET || "";
        // timingSafeEqual requires equal-length buffers — pad to same length
        const a = Buffer.alloc(Math.max(provided.length, secret.length));
        const b = Buffer.alloc(Math.max(provided.length, secret.length));
        Buffer.from(provided).copy(a);
        Buffer.from(secret).copy(b);
        const match = provided.length === secret.length && crypto.timingSafeEqual(a, b);
        if (match) {
            setSessionCookie(res, "shared", true);
            res.writeHead(302, { Location: "/" });
            res.end();
        } else {
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end(renderLoginPage("Incorrect password."));
        }
    } catch (err) {
        console.error("Login error:", err);
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("Login error");
    }
}

function getOAuthRedirectUri(req) {
    const proto = req.headers["x-forwarded-proto"] || "http";
    const host = req.headers["x-forwarded-host"] || req.headers.host;
    return `${proto}://${host}/oauth/callback`;
}

async function getManagerIds() {
    const { data } = await supabase
        .from("app_settings")
        .select("value")
        .eq("key", "manager_user_ids")
        .maybeSingle();
    return Array.isArray(data?.value) ? data.value.filter(Boolean) : [];
}

function handleOAuthStart(req, res) {
    const params = new URLSearchParams({
        client_id: SLACK_CLIENT_ID,
        user_scope: "identity.basic",
        redirect_uri: getOAuthRedirectUri(req),
    });
    res.writeHead(302, { Location: `https://slack.com/oauth/v2/authorize?${params}` });
    res.end();
}

async function handleOAuthCallback(req, res, url) {
    const code = url.searchParams.get("code");
    if (!code) { res.writeHead(400); res.end("Missing code"); return; }

    const body = new URLSearchParams({
        client_id: SLACK_CLIENT_ID,
        client_secret: SLACK_CLIENT_SECRET,
        code,
        redirect_uri: getOAuthRedirectUri(req),
    });

    let json;
    try {
        const r = await fetch("https://slack.com/api/oauth.v2.access", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: body.toString(),
        });
        json = await r.json();
    } catch (err) {
        console.error("OAuth token exchange failed:", err);
        res.writeHead(500); res.end("OAuth error"); return;
    }

    if (!json.ok) {
        console.error("Slack OAuth error:", json.error);
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("Login failed: " + json.error);
        return;
    }

    const userId = json.authed_user?.id;
    const teamId = json.team?.id;

    if (SLACK_TEAM_ID && teamId !== SLACK_TEAM_ID) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("Access denied: wrong workspace");
        return;
    }

    const managerIds = await getManagerIds();
    const isManager = managerIds.includes(userId);

    setSessionCookie(res, userId, isManager);
    res.writeHead(302, { Location: "/" });
    res.end();
}
const USER_ALLOWANCE_OVERRIDE_TABLE = "user_leave_allowances";

const POLISH_DATE_FORMAT = new Intl.DateTimeFormat("pl-PL", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    timeZone: "Europe/Warsaw",
});

function parseDateOnly(dateString) {
    const [year, month, day] = dateString.split("-").map(Number);
    return new Date(Date.UTC(year, month - 1, day));
}

function addUtcDays(date, days) {
    const next = new Date(date.getTime());
    next.setUTCDate(next.getUTCDate() + days);
    return next;
}

function formatDateForStorage(date) {
    const year = date.getUTCFullYear();
    const month = String(date.getUTCMonth() + 1).padStart(2, "0");
    const day = String(date.getUTCDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
}

function formatDate(dateString) {
    return POLISH_DATE_FORMAT.format(new Date(`${dateString}T12:00:00Z`));
}

function monthLabel(dateString) {
    return new Date(`${dateString}T12:00:00Z`).toLocaleDateString("en-US", {
        month: "long",
        year: "numeric",
        timeZone: "Europe/Warsaw",
    });
}

function getEasterSunday(year) {
    const a = year % 19;
    const b = Math.floor(year / 100);
    const c = year % 100;
    const d = Math.floor(b / 4);
    const e = b % 4;
    const f = Math.floor((b + 8) / 25);
    const g = Math.floor((b - f + 1) / 3);
    const h = (19 * a + b - d - g + 15) % 30;
    const i = Math.floor(c / 4);
    const k = c % 4;
    const l = (32 + 2 * e + 2 * i - h - k) % 7;
    const m = Math.floor((a + 11 * h + 22 * l) / 451);
    const month = Math.floor((h + l - 7 * m + 114) / 31);
    const day = ((h + l - 7 * m + 114) % 31) + 1;
    return new Date(Date.UTC(year, month - 1, day));
}

function getPolishPublicHolidaySet(year) {
    const easterSunday = getEasterSunday(year);
    const easterMonday = addUtcDays(easterSunday, 1);
    const corpusChristi = addUtcDays(easterSunday, 60);

    return new Set([
        `${year}-01-01`,
        `${year}-01-06`,
        `${year}-05-01`,
        `${year}-05-03`,
        formatDateForStorage(easterMonday),
        formatDateForStorage(corpusChristi),
        `${year}-08-15`,
        `${year}-11-01`,
        `${year}-11-11`,
        `${year}-12-25`,
        `${year}-12-26`,
    ]);
}

function calculateTimeOffStats(startDateString, endDateString) {
    const start = parseDateOnly(startDateString);
    const end = parseDateOnly(endDateString);

    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) {
        return { totalDays: 0, workingDays: 0 };
    }

    const holidaySets = new Map();
    let totalDays = 0;
    let workingDays = 0;

    for (let current = new Date(start.getTime()); current <= end; current = addUtcDays(current, 1)) {
        totalDays += 1;
        const year = current.getUTCFullYear();
        if (!holidaySets.has(year)) {
            holidaySets.set(year, getPolishPublicHolidaySet(year));
        }

        const iso = formatDateForStorage(current);
        const dayOfWeek = current.getUTCDay();
        const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
        const isHoliday = holidaySets.get(year).has(iso);

        if (!isWeekend && !isHoliday) {
            workingDays += 1;
        }
    }

    return { totalDays, workingDays };
}

function clipRequestToYear(startDateString, endDateString, year) {
    const requestStart = parseDateOnly(startDateString);
    const requestEnd = parseDateOnly(endDateString);
    const yearStart = new Date(Date.UTC(year, 0, 1));
    const yearEnd = new Date(Date.UTC(year, 11, 31));

    const start = requestStart > yearStart ? requestStart : yearStart;
    const end = requestEnd < yearEnd ? requestEnd : yearEnd;

    if (end < start) {
        return null;
    }

    return {
        startDate: formatDateForStorage(start),
        endDate: formatDateForStorage(end),
    };
}

async function getAnnualLeaveDaysLimit() {
    const { data, error } = await supabase
        .from("app_settings")
        .select("value")
        .eq("key", "annual_leave_days")
        .maybeSingle();

    if (error) {
        console.error("Failed to load annual leave days:", error);
        return DEFAULT_ANNUAL_LEAVE_DAYS;
    }

    const parsed = Number(data?.value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_ANNUAL_LEAVE_DAYS;
}

async function getUserAnnualLeaveAllowance(slackUserId, year) {
    const { data, error } = await supabase
        .from(USER_ALLOWANCE_OVERRIDE_TABLE)
        .select("annual_days")
        .eq("slack_user_id", slackUserId)
        .eq("year", year)
        .maybeSingle();

    if (error) {
        console.error("Failed to load user allowance override:", error);
        return null;
    }

    return data ? Number(data.annual_days) : null;
}

// In-memory cache so we don't hammer Slack on every page load
const avatarCache = new Map();

async function fetchSlackAvatarUrl(slackUserId) {
    if (avatarCache.has(slackUserId)) return avatarCache.get(slackUserId);
    const token = process.env.SLACK_BOT_TOKEN;
    if (!token) {
        console.log(`[avatar] SLACK_BOT_TOKEN not set — skipping Slack fetch for ${slackUserId}`);
        return null;
    }
    try {
        console.log(`[avatar] Fetching from Slack API for user ${slackUserId}`);
        const res = await fetch(
            `https://slack.com/api/users.info?user=${encodeURIComponent(slackUserId)}`,
            { headers: { Authorization: `Bearer ${token}` } },
        );
        const json = await res.json();
        if (!json.ok) {
            console.log(`[avatar] Slack API error for ${slackUserId}: ${json.error}`);
            avatarCache.set(slackUserId, null);
            return null;
        }
        const url = json.user?.profile?.image_48 || json.user?.profile?.image_72 || null;
        console.log(`[avatar] ${slackUserId} → ${url ? url : "no image found in profile"}`);
        avatarCache.set(slackUserId, url);
        return url;
    } catch (err) {
        console.log(`[avatar] Exception fetching avatar for ${slackUserId}: ${err.message}`);
        avatarCache.set(slackUserId, null);
        return null;
    }
}

async function getTeamMembers() {
    const { data, error } = await supabase
        .from("team_members")
        .select("slack_user_id, employee_name, avatar_url")
        .eq("is_active", true)
        .order("employee_name", { ascending: true });

    if (error) {
        // Fallback if avatar_url column doesn't exist yet
        if (error.code === "42703") {
            const fallback = await supabase
                .from("team_members")
                .select("slack_user_id, employee_name")
                .eq("is_active", true)
                .order("employee_name", { ascending: true });
            if (fallback.error) throw fallback.error;
            return (fallback.data || []).map((m) => ({ ...m, avatar_url: null }));
        }
        throw error;
    }

    const members = data || [];
    // Fill missing avatar_urls live from Slack API (cached per process lifetime)
    if (process.env.SLACK_BOT_TOKEN) {
        const missing = members.filter((m) => !m.avatar_url);
        console.log(`[avatar] ${members.length} members total, ${missing.length} missing avatar_url in DB`);
        await Promise.all(
            missing.map(async (m) => {
                m.avatar_url = await fetchSlackAvatarUrl(m.slack_user_id);
            }),
        );
    } else {
        console.log("[avatar] SLACK_BOT_TOKEN not set — avatars will fall back to initials");
    }
    return members;
}

async function getApprovedRequests() {
    const { data, error } = await supabase
        .from("time_off_requests")
        .select("id, slack_user_id, employee_name, start_date, end_date, reason, status, created_at")
        .eq("status", "approved")
        .order("start_date", { ascending: true });

    if (error) {
        throw error;
    }

    return data || [];
}

// Years the dashboard can show: a few past years for history, plus next year for planning.
function getDashboardYearRange() {
    const todayYear = new Date().getFullYear();
    return { todayYear, minYear: todayYear - 3, maxYear: todayYear + 1 };
}

function resolveDashboardYear(rawYear) {
    const { todayYear, minYear, maxYear } = getDashboardYearRange();
    const year = Number(rawYear);
    if (!Number.isInteger(year) || year < minYear || year > maxYear) return todayYear;
    return year;
}

async function buildDashboardData(year) {
    const currentYear = year;
    const { todayYear, minYear, maxYear } = getDashboardYearRange();
    const [globalAnnualLeaveDays, teamMembers, approvedRequests] = await Promise.all([
        getAnnualLeaveDaysLimit(),
        getTeamMembers(),
        getApprovedRequests(),
    ]);

    const colors = [
        "#3E63DD",
        "#7C9EF4",
        "#91C8FF",
        "#8D8AF8",
        "#53C3C5",
        "#4F6BED",
        "#A6BFFF",
        "#6E83FA",
        "#6AD3D1",
        "#9CB2F7",
    ];

    // Only leave that overlaps the selected year
    const yearRequests = approvedRequests.filter((r) => clipRequestToYear(r.start_date, r.end_date, currentYear));

    const memberSummaries = [];
    const memberColorMap = new Map();

    for (const [index, member] of teamMembers.entries()) {
        const allowanceOverride = await getUserAnnualLeaveAllowance(member.slack_user_id, currentYear);
        const annualLeaveDays = allowanceOverride ?? globalAnnualLeaveDays;
        const memberRequests = yearRequests.filter((r) => r.slack_user_id === member.slack_user_id);

        let usedWorkingDays = 0;
        for (const request of memberRequests) {
            const clipped = clipRequestToYear(request.start_date, request.end_date, currentYear);
            if (!clipped) continue;
            usedWorkingDays += calculateTimeOffStats(clipped.startDate, clipped.endDate).workingDays;
        }

        const color = colors[index % colors.length];
        memberColorMap.set(member.slack_user_id, color);

        memberSummaries.push({
            slack_user_id: member.slack_user_id,
            employee_name: member.employee_name,
            avatar_url: member.avatar_url || null,
            allowance: annualLeaveDays,
            used: usedWorkingDays,
            available: Math.max(annualLeaveDays - usedWorkingDays, 0),
            requestCount: memberRequests.length,
            requests: memberRequests.map((r) => ({
                ...r,
                totalDays: calculateTimeOffStats(r.start_date, r.end_date).totalDays,
                workingDays: calculateTimeOffStats(r.start_date, r.end_date).workingDays,
                monthLabel: monthLabel(r.start_date),
            })),
            color,
        });
    }

    const events = yearRequests.map((r) => ({
        id: r.id,
        slackUserId: r.slack_user_id,
        employeeName: r.employee_name,
        start: r.start_date,
        end: r.end_date,
        reason: r.reason || "",
        monthLabel: monthLabel(r.start_date),
        totalDays: calculateTimeOffStats(r.start_date, r.end_date).totalDays,
        workingDays: calculateTimeOffStats(r.start_date, r.end_date).workingDays,
        color: memberColorMap.get(r.slack_user_id) || "#3E63DD",
    }));

    const totalUsedWorkingDays = memberSummaries.reduce((sum, m) => sum + m.used, 0);
    const totalAvailableWorkingDays = memberSummaries.reduce((sum, m) => sum + m.available, 0);

    return {
        generatedAt: new Date().toISOString(),
        currentYear,
        todayYear,
        minYear,
        maxYear,
        totals: {
            teamMembers: memberSummaries.length,
            approvedRequests: events.length,
            usedWorkingDays: totalUsedWorkingDays,
            availableWorkingDays: totalAvailableWorkingDays,
            annualAllowance: globalAnnualLeaveDays,
        },
        members: memberSummaries,
        events,
    };
}

function renderHtml() {
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Team Leave</title>
  <link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>🌴</text></svg>">
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: Inter, ui-sans-serif, system-ui, sans-serif; background: #F5F5F5; color: #111; -webkit-font-smoothing: antialiased; }
    .page { max-width: 1440px; margin: 0 auto; padding: 28px 24px 56px; display: flex; flex-direction: column; gap: 12px; }

    .header { display: flex; align-items: baseline; gap: 12px; padding-bottom: 4px; }
    .header-title { font-size: 18px; font-weight: 700; letter-spacing: -0.02em; }
    .header-sub { font-size: 12px; color: #999; font-weight: 500; }
    .year-nav { display: inline-flex; align-items: center; gap: 4px; align-self: center; }
    .year-btn { border: 1px solid #E0E0E0; background: #fff; color: #333; width: 26px; height: 26px; border-radius: 8px; font-size: 14px; font-weight: 700; cursor: pointer; font-family: inherit; line-height: 1; }
    .year-btn:hover:not(:disabled) { background: #F5F5F5; }
    .year-btn:disabled { color: #ccc; cursor: default; }

    .filter-bar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .chip { border: 1px solid #E0E0E0; border-radius: 999px; padding: 5px 12px; font-size: 12px; font-weight: 600; color: #333; background: #fff; cursor: pointer; line-height: 1; font-family: inherit; }
    .chip:hover { border-color: #bbb; }
    .chip.active { border-color: #111; background: #111; color: #fff; }
    .btn-ghost { border: 1px solid #E0E0E0; background: transparent; color: #999; padding: 5px 12px; border-radius: 999px; font-size: 12px; font-weight: 600; cursor: pointer; font-family: inherit; margin-left: auto; }
    .btn-ghost:hover { border-color: #bbb; color: #555; }

    .card { background: #fff; border: 1px solid #E8E8E8; border-radius: 16px; overflow: hidden; }
    .card-hd { padding: 16px 20px 14px; display: flex; justify-content: space-between; align-items: center; gap: 12px; }
    .card-title { font-size: 13px; font-weight: 700; letter-spacing: -0.01em; }
    .card-sub { font-size: 11px; color: #999; margin-top: 2px; font-weight: 500; }
    .btn-sm { border: 1px solid #E0E0E0; background: #fff; color: #333; padding: 6px 12px; border-radius: 8px; font-size: 12px; font-weight: 600; cursor: pointer; font-family: inherit; white-space: nowrap; }
    .btn-sm:hover { background: #F5F5F5; }

    /* ── Timeline table (table = reliable sticky columns) ── */
    .timeline-wrap { overflow-x: auto; overflow-y: visible; }
    /* table-layout: fixed + <colgroup> = correct column widths regardless of row structure */
    .tl-table { border-collapse: collapse; table-layout: fixed; border-top: 1px solid #EBEBEB; border-left: 1px solid #EBEBEB; }
    .tl-table th, .tl-table td { padding: 0; border-right: 1px solid #EBEBEB; border-bottom: 1px solid #EBEBEB; }
    .tl-name { position: sticky; left: 0; z-index: 2; background: #fff; }
    .tl-month-corner { background: #F8F8F8 !important; height: 22px; z-index: 3 !important; }
    .tl-month-th { background: #F8F8F8; height: 22px; font-size: 10px; font-weight: 700; color: #555; text-transform: uppercase; letter-spacing: 0.07em; padding: 0 8px !important; white-space: nowrap; overflow: hidden; text-align: left; vertical-align: middle; }
    .tl-month-sep { border-right: 2px solid #999 !important; }
    .tl-day-th { height: 40px; text-align: center; vertical-align: middle; }
    .tl-day-th.weekend { background: #FAFAFA; }
    .tl-day-th.today { background: #EEF3FF; }
    .tl-day-th.today .tl-dow { color: #2563EB; opacity: 0.6; }
    .tl-day-th.today .tl-day { color: #2563EB; font-weight: 800; }
    .tl-day-th.month-start { border-left: 2px solid #999 !important; }
    .tl-dow { display: block; font-size: 8px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: #ccc; line-height: 1; }
    .tl-day { display: block; font-size: 11px; font-weight: 600; color: #aaa; line-height: 1.5; }
    .tl-name-inner { display: flex; align-items: center; gap: 8px; padding: 0 12px; height: 40px; }
    .tl-team-label { height: 40px; vertical-align: middle; }
    .tl-cell { height: 40px; position: relative; }
    .tl-cell.weekend { background: #FAFAFA; }
    .tl-cell.leave { background: #EEF3FF; }
    .tl-cell.leave::after { content: ""; position: absolute; left: 3px; right: 3px; top: 50%; height: 12px; transform: translateY(-50%); border-radius: 999px; background: #BFCFFA; }
    .tl-cell.today { box-shadow: inset 2px 0 0 #2563EB, inset -2px 0 0 #2563EB; }
    .tl-cell.month-start { border-left: 2px solid #999 !important; }
    .av { width: 24px; height: 24px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; color: #fff; font-size: 8px; font-weight: 800; flex: none; }
    .av-img { width: 24px; height: 24px; border-radius: 50%; object-fit: cover; flex: none; display: block; }
    .pname { font-size: 12px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: #222; }

    /* ── Stats ── */
    .stats-row { display: grid; grid-template-columns: repeat(5, 1fr); }
    .stat-box { padding: 16px 20px; border-right: 1px solid #E8E8E8; }
    .stat-box:last-child { border-right: 0; }
    .stat-label { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.07em; color: #aaa; margin-bottom: 6px; }
    .stat-value { font-size: 24px; font-weight: 800; letter-spacing: -0.04em; line-height: 1; color: #111; }
    .stat-desc { font-size: 11px; color: #bbb; margin-top: 3px; font-weight: 500; }

    /* ── Events grouped by month ── */
    .evt-count { background: #F0F0F0; border-radius: 999px; padding: 1px 7px; font-size: 10px; font-weight: 700; color: #888; margin-left: 4px; }
    table.evt-table { width: 100%; border-collapse: collapse; }
    table.evt-table thead th { text-align: left; font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.07em; color: #ccc; padding: 12px 20px 10px; border-bottom: 1px solid #F0F0F0; }
    table.evt-table tbody td { padding: 10px 20px; border-top: 1px solid #F7F7F7; font-size: 13px; font-weight: 500; color: #333; }
    table.evt-table .evt-month-row td { background: #FAFAFA; padding: 6px 20px; font-size: 10px; font-weight: 700; color: #999; text-transform: uppercase; letter-spacing: 0.07em; border-top: 1px solid #EBEBEB; }
    table.evt-table .evt-gap-row td { height: 12px; background: #fff; border: none; padding: 0; }
    .empty { padding: 32px 20px; text-align: center; color: #bbb; font-size: 13px; }

    /* ── People balances ── */
    .p-row { display: grid; grid-template-columns: 200px 1fr 120px; align-items: center; gap: 16px; padding: 12px 20px; border-bottom: 1px solid #F7F7F7; }
    .p-row:last-child { border-bottom: 0; }
    .p-identity { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .p-name { font-size: 12px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .p-bar-wrap { display: flex; align-items: center; gap: 10px; }
    .p-bar-track { flex: 1; height: 5px; background: #F0F0F0; border-radius: 999px; overflow: hidden; }
    .p-bar-fill { height: 100%; background: #2563EB; border-radius: 999px; transition: width 0.4s; }
    .p-nums { text-align: right; white-space: nowrap; }
    .p-used { font-size: 13px; font-weight: 700; color: #111; }
    .p-total { font-size: 12px; color: #bbb; font-weight: 500; }
    .p-avail { font-size: 11px; color: #aaa; margin-top: 1px; }

    @media (max-width: 900px) { .stats-row { grid-template-columns: repeat(2, 1fr); } .stat-box { border-bottom: 1px solid #E8E8E8; } .p-row { grid-template-columns: 160px 1fr 90px; gap: 10px; } }
    @media (max-width: 500px) { .page { padding: 16px 12px 40px; } .stats-row { grid-template-columns: 1fr; } .p-row { grid-template-columns: 1fr auto; } .p-bar-wrap { display: none; } }
  </style>
</head>
<body>
  <div class="page">
    <div class="header">
      <span class="header-title" id="headerTitle">Team Leave</span>
      <span class="year-nav">
        <button class="year-btn" id="prevYear" title="Previous year" disabled>&lsaquo;</button>
        <button class="year-btn" id="nextYear" title="Next year" disabled>&rsaquo;</button>
      </span>
      <span class="header-sub" id="headerSub">Loading…</span>
    </div>

    <div class="filter-bar">
      <div id="memberChips" style="display:contents"></div>
      <button class="btn-ghost" id="resetFilters">Reset</button>
    </div>

    <div class="card">
      <div class="card-hd">
        <div><div class="card-title">Team Timeline</div><div class="card-sub">Full year · scroll horizontally · avatars stay pinned</div></div>
        <button class="btn-sm" id="jumpToday">Jump to Today</button>
      </div>
      <div class="timeline-wrap"><div id="timelineGrid"></div></div>
    </div>

    <div class="card" id="leaveCard">
      <div class="card-hd" style="border-bottom:1px solid #F0F0F0">
        <div><div class="card-title">All approved leave</div><div class="card-sub">Grouped by month · empty months hidden</div></div>
      </div>
      <div id="eventsTable"></div>
    </div>

    <div class="card stats-row" id="statsRow"></div>

    <div class="card" id="balancesCard">
      <div class="card-hd" style="border-bottom:1px solid #F0F0F0">
        <div><div class="card-title">Leave balances</div><div class="card-sub">Days used vs allowance per person</div></div>
      </div>
      <div id="peopleSection"></div>
    </div>
  </div>
  <script>
    var state = { data: null, selectedMembers: new Set(), loadToken: 0 };

    function getFilteredEvents() {
      if (!state.data) return [];
      return state.data.events.filter(function (e) {
        return state.selectedMembers.size === 0 || state.selectedMembers.has(e.slackUserId);
      });
    }

    function getFilteredMembers() {
      if (!state.data) return [];
      if (state.selectedMembers.size === 0) return state.data.members;
      return state.data.members.filter(function (m) { return state.selectedMembers.has(m.slack_user_id); });
    }

    function fmtDate(iso) {
      var p = iso.split("-");
      return p[2] + "." + p[1] + "." + p[0];
    }

    function avatarHtml(member, cls) {
      var initials = member.employee_name.split(/\s+/).map(function (p) { return p[0] || ""; }).join("").slice(0, 2).toUpperCase();
      return member.avatar_url
        ? '<img src="' + member.avatar_url + '" class="' + (cls || "av-img") + '" alt="' + member.employee_name + '">'
        : '<span class="' + (cls ? cls.replace("av-img", "av") : "av") + '" style="background:' + member.color + '">' + initials + '</span>';
    }

    function renderStats() {
      var container = document.getElementById("statsRow");
      var members = getFilteredMembers();
      var events = getFilteredEvents();
      var used = members.reduce(function (s, m) { return s + m.used; }, 0);
      var available = members.reduce(function (s, m) { return s + m.available; }, 0);
      var pct = members.length ? Math.round(used / Math.max(used + available, 1) * 100) : 0;
      function sb(label, value, desc) {
        return '<div class="stat-box"><div class="stat-label">' + label + '</div><div class="stat-value">' + value + '</div><div class="stat-desc">' + desc + '</div></div>';
      }
      container.innerHTML =
        sb("Members", members.length, "active") +
        sb("Requests", events.length, "approved") +
        sb("Used", used, "working days") +
        sb("Available", available, "working days") +
        sb("Utilization", pct + "%", "of allowance");
    }

    function renderMemberChips() {
      var container = document.getElementById("memberChips");
      if (!state.data) return;
      container.innerHTML = state.data.members.map(function (m) {
        return '<button class="chip ' + (state.selectedMembers.has(m.slack_user_id) ? "active" : "") + '" data-id="' + m.slack_user_id + '">' + m.employee_name + '</button>';
      }).join("");
      container.querySelectorAll(".chip").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var id = btn.getAttribute("data-id");
          if (state.selectedMembers.has(id)) state.selectedMembers.delete(id); else state.selectedMembers.add(id);
          renderAll();
        });
      });
    }

    function jumpToToday() {
      var wrap = document.querySelector(".timeline-wrap");
      if (!wrap) return;
      var el = document.getElementById("timeline-today");
      // Viewing another year: there is no "today" column, so go to its start
      if (!el) { wrap.scrollTo({ left: 0, behavior: "smooth" }); return; }
      var wrapRect = wrap.getBoundingClientRect();
      var elRect = el.getBoundingClientRect();
      var target = wrap.scrollLeft + elRect.left - wrapRect.left - wrapRect.width / 2 + elRect.width / 2;
      wrap.scrollTo({ left: Math.max(0, target), behavior: "smooth" });
    }

    function renderTimeline() {
      var container = document.getElementById("timelineGrid");
      var members = getFilteredMembers();
      if (!state.data) return;
      var year = state.data.currentYear;
      var todayIso = new Date().toISOString().slice(0, 10);
      var dowNames = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

      var monthsData = [];
      var totalDays = 0;
      for (var m = 0; m < 12; m += 1) {
        var daysInMonth = new Date(Date.UTC(year, m + 1, 0)).getUTCDate();
        var monthName = new Date(Date.UTC(year, m, 1)).toLocaleDateString("en-US", { month: "long", timeZone: "Europe/Warsaw" });
        var days = [];
        for (var d = 1; d <= daysInMonth; d += 1) {
          var dateObj = new Date(Date.UTC(year, m, d));
          var iso = year + "-" + String(m + 1).padStart(2, "0") + "-" + String(d).padStart(2, "0");
          days.push({ iso: iso, day: d, dow: dateObj.getUTCDay() });
          totalDays += 1;
        }
        monthsData.push({ name: monthName, days: days });
      }

      // Build as <table> — sticky first column is reliable in tables across all browsers.
      // <colgroup> is required so table-layout:fixed actually uses our widths
      // (widths on cells in row 2+ are ignored in fixed layout; row 1 uses colspan so no individual widths).
      var COL_W = 50; // px per day — table-layout:fixed needs explicit table width to not shrink
      var NAME_W = 190;
      var tableW = NAME_W + totalDays * COL_W;
      var html = '<table class="tl-table" style="width:' + tableW + 'px">';
      html += '<colgroup><col style="width:' + NAME_W + 'px"><col span="' + totalDays + '" style="width:' + COL_W + 'px"></colgroup>';

      // Row 1: month labels with colspan
      html += '<thead><tr>';
      html += '<th class="tl-name tl-month-corner"></th>';
      monthsData.forEach(function (month, mi) {
        var isLast = mi === monthsData.length - 1;
        html += '<th class="tl-month-th' + (isLast ? '' : ' tl-month-sep') + '" colspan="' + month.days.length + '">' + month.name + '</th>';
      });
      html += '</tr>';

      // Row 2: day + weekday headers
      html += '<tr>';
      html += '<th class="tl-name tl-team-label"><div class="tl-name-inner"><span style="font-size:10px;font-weight:700;color:#aaa">Team</span></div></th>';
      monthsData.forEach(function (month, mi) {
        month.days.forEach(function (d, di) {
          var isWeekend = d.dow === 0 || d.dow === 6;
          var isToday = d.iso === todayIso;
          var isMonthStart = mi > 0 && di === 0;
          var cls = "tl-day-col tl-day-th" + (isToday ? " today" : "") + (isWeekend ? " weekend" : "") + (isMonthStart ? " month-start" : "");
          html += '<th class="' + cls + '"' + (isToday ? ' id="timeline-today"' : '') + '>';
          html += '<span class="tl-dow">' + dowNames[d.dow] + '</span><span class="tl-day">' + d.day + '</span>';
          html += '</th>';
        });
      });
      html += '</tr></thead>';

      // Member rows
      html += '<tbody>';
      members.forEach(function (member) {
        html += '<tr>';
        html += '<td class="tl-name"><div class="tl-name-inner">' + avatarHtml(member, "av-img") + '<span class="pname">' + member.employee_name + '</span></div></td>';
        monthsData.forEach(function (month, mi) {
          month.days.forEach(function (d, di) {
            var onLeave = member.requests.some(function (req) { return d.iso >= req.start_date && d.iso <= req.end_date; });
            var isWeekend = d.dow === 0 || d.dow === 6;
            var isToday = d.iso === todayIso;
            var isMonthStart = mi > 0 && di === 0;
            var cls = "tl-day-col tl-cell" + (onLeave ? " leave" : "") + (isToday ? " today" : "") + (isWeekend ? " weekend" : "") + (isMonthStart ? " month-start" : "");
            html += '<td class="' + cls + '" title="' + member.employee_name + ' \u00b7 ' + d.iso + '"></td>';
          });
        });
        html += '</tr>';
      });
      html += '</tbody></table>';

      container.innerHTML = html;
    }

    function renderEventsTable() {
      var container = document.getElementById("eventsTable");
      var events = getFilteredEvents();
      if (!events.length) {
        container.innerHTML = '<div class="empty">No approved leave for the selected filters.</div>';
        return;
      }
      var groups = {};
      var order = [];
      events.forEach(function (e) {
        var key = e.start.slice(0, 7);
        if (!groups[key]) { groups[key] = []; order.push(key); }
        groups[key].push(e);
      });
      var todayKey = new Date().toISOString().slice(0, 7);
      // Single table — header once at top, month separator rows between groups
      var html = '<table class="evt-table"><thead><tr><th>Employee</th><th>Dates</th><th>Days (working)</th><th>Reason</th></tr></thead><tbody>';
      order.forEach(function (key) {
        var grp = groups[key];
        var label = key === todayKey
          ? "This month"
          : new Date(key + "-01T12:00:00Z").toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "Europe/Warsaw" });
        html += '<tr class="evt-month-row"><td colspan="4">' + label + '<span class="evt-count">' + grp.length + '</span></td></tr>';
        grp.forEach(function (e) {
          html += '<tr><td><strong style="color:#111;font-weight:700">' + e.employeeName + '</strong></td>' +
            '<td>' + fmtDate(e.start) + ' \u2192 ' + fmtDate(e.end) + '</td>' +
            '<td>' + e.totalDays + ' (' + e.workingDays + ')</td>' +
            '<td style="color:#bbb">' + (e.reason || '\u2014') + '</td></tr>';
        });
        html += '<tr class="evt-gap-row"><td colspan="4"></td></tr>';
      });
      html += '</tbody></table>';
      container.innerHTML = html;
    }

    function renderPeopleSection() {
      var container = document.getElementById("peopleSection");
      var isManager = state.data && state.data.isManager;
      var currentUserId = state.data && state.data.currentUserId;
      var members = getFilteredMembers();
      // Non-managers see only their own balance
      if (!isManager && currentUserId && currentUserId !== "shared") {
        members = members.filter(function (m) { return m.slack_user_id === currentUserId; });
      }
      if (!members.length) { container.innerHTML = '<div class="empty">No data.</div>'; return; }
      container.innerHTML = members.map(function (m) {
        var pct = Math.min(Math.round(m.used / Math.max(m.allowance, 1) * 100), 100);
        return '<div class="p-row">' +
          '<div class="p-identity">' + avatarHtml(m, "av-img") + '<span class="p-name">' + m.employee_name + '</span></div>' +
          '<div class="p-bar-wrap"><div class="p-bar-track"><div class="p-bar-fill" style="width:' + pct + '%"></div></div></div>' +
          '<div class="p-nums"><div class="p-used">' + m.used + ' <span class="p-total">/ ' + m.allowance + ' days</span></div><div class="p-avail">' + m.available + ' remaining</div></div>' +
          '</div>';
      }).join("");
    }

    function renderAll() {
      var isManager = state.data && state.data.isManager;
      document.getElementById("statsRow").style.display = isManager ? "" : "none";
      document.getElementById("balancesCard").style.display = ""; // visible for everyone
      renderMemberChips();
      renderStats();
      renderTimeline();
      renderEventsTable();
      renderPeopleSection();
    }

    async function fetchDashboard(year) {
      var url = "/api/dashboard-data" + (year ? "?year=" + encodeURIComponent(year) : "");
      var response = await fetch(url, { credentials: "same-origin" });
      // Expired session redirects to the login page, which is HTML, not JSON
      if (response.redirected || !response.ok) throw new Error("Dashboard request failed: " + response.status);
      return response.json();
    }

    function updateYearNav() {
      var data = state.data;
      document.getElementById("prevYear").disabled = !data || data.currentYear <= data.minYear;
      document.getElementById("nextYear").disabled = !data || data.currentYear >= data.maxYear;
    }

    function applyData(data) {
      state.data = data;
      document.getElementById("headerTitle").textContent = "Team Leave \u00b7 " + data.currentYear;
      document.getElementById("headerSub").textContent = data.members.length + " members";
      // Keep the selected year in the address bar so refresh stays on it
      var url = new URL(window.location.href);
      if (data.currentYear === data.todayYear) url.searchParams.delete("year");
      else url.searchParams.set("year", data.currentYear);
      window.history.replaceState(null, "", url.toString());
      updateYearNav();
      renderAll();
      window.requestAnimationFrame(jumpToToday);
    }

    async function changeYear(delta) {
      if (!state.data) return;
      var token = ++state.loadToken;
      var targetYear = state.data.currentYear + delta;
      document.getElementById("prevYear").disabled = true;
      document.getElementById("nextYear").disabled = true;
      document.getElementById("headerSub").textContent = "Loading " + targetYear + "\u2026";
      try {
        var data = await fetchDashboard(targetYear);
        if (token !== state.loadToken) return; // a newer click won
        applyData(data);
      } catch (err) {
        console.error(err);
        if (token !== state.loadToken) return;
        document.getElementById("headerSub").textContent = "Could not load " + targetYear + " \u2014 refresh the page";
        updateYearNav();
      }
    }

    async function boot() {
      var requestedYear = new URL(window.location.href).searchParams.get("year");
      var data = await fetchDashboard(requestedYear);
      document.getElementById("resetFilters").addEventListener("click", function () { state.selectedMembers = new Set(); renderAll(); });
      document.getElementById("jumpToday").addEventListener("click", jumpToToday);
      document.getElementById("prevYear").addEventListener("click", function () { changeYear(-1); });
      document.getElementById("nextYear").addEventListener("click", function () { changeYear(1); });
      applyData(data);
    }

    boot().catch(function (err) {
      console.error(err);
      document.body.innerHTML = '<div style="padding:48px;font-family:Inter,sans-serif;color:#111">Could not load dashboard.</div>';
    });
  </script>
</body>
</html>`;
}

async function handleApiDashboardData(req, res, session) {
    try {
        const url = new URL(req.url, "http://localhost");
        const payload = await buildDashboardData(resolveDashboardYear(url.searchParams.get("year")));
        payload.isManager = session ? session.isManager : true;
        payload.currentUserId = session ? session.userId : null;
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(payload));
    } catch (error) {
        console.error("Dashboard API failed:", error);
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Could not load dashboard data." }));
    }
}

// Attach all web calendar routes to an Express router (used by app.js)
module.exports = function attachWebCalendar(router) {
    // Public routes — no auth required
    router.get("/health", (_req, res) => { res.writeHead(200); res.end("OK"); });
    router.get("/oauth/start", (req, res) => handleOAuthStart(req, res));
    router.get("/oauth/callback", async (req, res) => {
        const url = new URL(req.url, `http://${req.headers.host}`);
        await handleOAuthCallback(req, res, url);
    });
    router.get("/login", (_req, res) => {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderLoginPage());
    });
    router.post("/login", async (req, res) => {
        await handleLoginPost(req, res);
    });

    // Helper: check session and refresh cookie, returns session or null
    function requireSession(req, res) {
        const session = getSession(req);
        if (!session) {
            res.writeHead(302, { Location: OAUTH_ENABLED ? "/oauth/start" : "/login" });
            res.end();
            return null;
        }
        if (session.userId) setSessionCookie(res, session.userId, session.isManager);
        return session;
    }

    // Protected routes
    router.get("/api/dashboard-data", async (req, res) => {
        const session = requireSession(req, res);
        if (!session) return;
        await handleApiDashboardData(req, res, session);
    });

    router.get(["/", "/calendar"], (req, res) => {
        const session = requireSession(req, res);
        if (!session) return;
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderHtml());
    });
};
