import { isScoped, parseJarvisScope, wantsMetric, type Campus, type JarvisScope } from "../scope";
import { assignmentMetrics, readStatusPhase, researchStatusId, type NotionPage as ResearchPage } from "../research/model";
import { queryDataSource } from "../research/notion";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const NOTION_VERSION = "2026-03-11";
const PIPELINE_DATA_SOURCE = "2a3fd7a6-1dcc-4b57-b394-0f8821b3a2c7";
const BC_PIPELINE_DATA_SOURCE = "c62767c6-3b89-4f45-82d5-9b8a17eb71ee";
const TASKS_DATA_SOURCE = "a759e18e-945e-4efe-9749-5d16dd39e758";
const RESEARCH_TEAM_SOURCE = "c1ebdb3e-649c-4c5a-9ed2-e1099ac673ce";
const MAX_PAGES = 20;

type NotionProperty = {
  title?: Array<{ plain_text?: string }>;
  rich_text?: Array<{ plain_text?: string }>;
  select?: { name?: string } | null;
  status?: { name?: string } | null;
  formula?: { string?: string } | null;
  email?: string | null;
  multi_select?: Array<{ name?: string }>;
  date?: { start?: string; end?: string | null } | null;
};

type NotionPage = {
  properties?: Record<string, NotionProperty>;
  in_trash?: boolean;
  is_archived?: boolean;
  archived?: boolean;
};

function propertyText(property?: NotionProperty): string {
  if (!property) return "";
  return (
    property.select?.name ??
    property.status?.name ??
    property.formula?.string ??
    property.email ??
    property.title?.map((part) => part.plain_text ?? "").join("") ??
    property.rich_text?.map((part) => part.plain_text ?? "").join("") ??
    ""
  ).trim();
}

async function queryAllPages(dataSourceId: string): Promise<NotionPage[]> {
  const token = process.env.NOTION_TOKEN;
  if (!token) throw new Error("Notion service is not configured");

  const pages: NotionPage[] = [];
  let startCursor: string | undefined;

  for (let pageNumber = 0; pageNumber < MAX_PAGES; pageNumber += 1) {
    const response = await fetch(
      `https://api.notion.com/v1/data_sources/${dataSourceId}/query`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "Notion-Version": NOTION_VERSION,
        },
        body: JSON.stringify({
          page_size: 100,
          is_archived: false,
          ...(startCursor ? { start_cursor: startCursor } : {}),
        }),
        signal: AbortSignal.timeout(10000),
        cache: "no-store",
      },
    );

    if (!response.ok) {
      console.error("Jarvis metrics Notion query failed", {
        dataSourceId,
        status: response.status,
      });
      throw new Error("Notion metrics query failed");
    }

    const result = (await response.json()) as {
      results?: NotionPage[];
      has_more?: boolean;
      next_cursor?: string | null;
    };
    pages.push(...(result.results ?? []));

    if (!result.has_more) return pages;
    if (!result.next_cursor) throw new Error("Notion metrics pagination was incomplete");
    startCursor = result.next_cursor;
  }

  throw new Error("Notion metrics pagination exceeded its safety limit");
}

function isVolunteerRecord(page: NotionPage): boolean {
  if (page.in_trash || page.is_archived || page.archived) return false;
  const p = page.properties ?? {};
  // Mirror the JARVIS volunteer chart: a named record other than the QA test.
  const name = propertyText(p.Volunteer);
  return Boolean(name) && name !== "Campus2Care QA Test";
}

const SCHOOL_HOST: Record<string, Campus> = { "bu.edu": "BU", "bc.edu": "BC" };

function normalizedEmail(value: string): string {
  return value.trim().toLowerCase();
}

function emailValues(page: NotionPage, names: readonly string[]): string[] {
  const properties = page.properties ?? {};
  return names
    .map((name) => normalizedEmail(propertyText(properties[name])))
    .filter((email) => email.includes("@"));
}

function schoolCampuses(emails: readonly string[]): Campus[] {
  const found = new Set<Campus>();
  for (const email of emails) {
    const host = email.slice(email.lastIndexOf("@") + 1);
    const campus = SCHOOL_HOST[host];
    if (campus) found.add(campus);
  }
  return [...found];
}

function pipelineEmails(pages: NotionPage[]): Set<string> {
  const emails = new Set<string>();
  for (const page of pages) {
    if (page.in_trash || page.is_archived || page.archived) continue;
    for (const email of emailValues(page, ["Email", "Alternate Email"])) emails.add(email);
  }
  return emails;
}

// The v1.6 assignment roster has no Campus property. A @bu.edu or @bc.edu
// address on Owner Email or Portal Email is the campus. When neither address
// is a school domain, fall back to the same address on that campus pipeline.
// Conflicting school domains are left unscoped.
function onCampus(page: NotionPage, campus: Campus, knownEmails: Set<string>): boolean {
  const emails = emailValues(page, ["Owner Email", "Portal Email"]);
  const schools = schoolCampuses(emails);
  if (schools.length > 1) return false;
  if (schools.length === 1) return schools[0] === campus;
  return emails.some((email) => knownEmails.has(email));
}

// Keep the same stage labels and blank-stage bucket as the native Notion chart.
const STAGE_NAMES = ["Cleared", "Hospital Onboarding", "Needs Interview", "Needs Placement", "Needs Workshop", "No Stage"] as const;
type StageName = (typeof STAGE_NAMES)[number];

function campusPipelineSummary(pages: NotionPage[]) {
  const stages = Object.fromEntries(STAGE_NAMES.map(stage => [stage, 0])) as Record<StageName, number>;
  for (const page of pages) {
    if (!isVolunteerRecord(page)) continue;
    const stage = propertyText(page.properties?.Stage);
    const group = STAGE_NAMES.some(name => name === stage) ? stage as StageName : "No Stage";
    stages[group] += 1;
  }
  return { total: Object.values(stages).reduce((sum, count) => sum + count, 0), cleared: stages.Cleared, stages };
}

function easternDate(value: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(value);
}

function isDueTask(page: NotionPage, today: string): boolean {
  if (!isOpenTask(page)) return false;
  const due = page.properties?.Due?.date;
  const value = due?.end || due?.start;
  if (!value) return false;
  const day = /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : easternDate(new Date(value));
  return day <= today;
}

function isOpenTask(page: NotionPage): boolean {
  if (page.in_trash || page.is_archived || page.archived) return false;
  const properties = page.properties ?? {};
  const status = propertyText(properties.Status);
  return status !== "Done" && status !== "Archived";
}

// Cleared for the official assignment: non-leadership rows on the v1.6 roster
// whose Status is "Approved as training complete" or "Needs supervisor review".
// Phase still comes from the Research Status database when that source is
// configured and shared; a missing source does not fail the rest of the HQ banner.
async function researchProgress(teamPages: NotionPage[]) {
  let phase = "unset";
  const statusId = researchStatusId();
  if (statusId) {
    const status = await queryDataSource(statusId, true);
    if (status.access === "ok") phase = readStatusPhase(status.pages as ResearchPage[]);
  }
  return assignmentMetrics(teamPages as ResearchPage[], phase);
}

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return Response.json(body, {
    status,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Accept",
      "Cache-Control": "no-store",
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

export async function OPTIONS(): Promise<Response> {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Accept",
      "Access-Control-Max-Age": "86400",
      "Cache-Control": "no-store",
    },
  });
}

async function scopedMetrics(scope: JarvisScope): Promise<Response> {
  const campusList: Campus[] = scope.campus ? [scope.campus] : ["BU", "BC"];
  const pipeline = wantsMetric(scope, "volunteers") || wantsMetric(scope, "cleared");
  const tasks = wantsMetric(scope, "tasks");
  const research = wantsMetric(scope, "research");
  const campusRoster = research && scope.campus !== null;
  try {
    const queries: Promise<void>[] = [];
    let buPages: NotionPage[] = [];
    let bcPages: NotionPage[] = [];
    let taskPages: NotionPage[] = [];
    let teamPages: NotionPage[] = [];

    if ((pipeline || campusRoster) && campusList.includes("BU")) {
      queries.push(queryAllPages(PIPELINE_DATA_SOURCE).then((pages) => { buPages = pages; }));
    }
    if ((pipeline || campusRoster) && campusList.includes("BC")) {
      queries.push(queryAllPages(BC_PIPELINE_DATA_SOURCE).then((pages) => { bcPages = pages; }));
    }
    if (tasks) queries.push(queryAllPages(TASKS_DATA_SOURCE).then((pages) => { taskPages = pages; }));
    if (research) queries.push(queryAllPages(RESEARCH_TEAM_SOURCE).then((pages) => { teamPages = pages; }));
    await Promise.all(queries);

    const body: Record<string, unknown> = { updatedAt: new Date().toISOString() };
    if (scope.campus) body.campus = scope.campus;
    if (scope.metrics) body.metrics = scope.metrics;
    if (pipeline) {
      const campuses: Partial<Record<Campus, ReturnType<typeof campusPipelineSummary>>> = {};
      if (campusList.includes("BU")) campuses.BU = campusPipelineSummary(buPages);
      if (campusList.includes("BC")) campuses.BC = campusPipelineSummary(bcPages);
      body.campuses = campuses;
      const rows = campusList.map((campus) => {
        const row = campuses[campus];
        if (!row) throw new Error("Missing campus summary");
        return row;
      });
      if (wantsMetric(scope, "volunteers")) {
        body.totalVolunteers = rows.reduce((sum, row) => sum + row.total, 0);
      }
      if (wantsMetric(scope, "cleared")) {
        body.clearedVolunteers = rows.reduce((sum, row) => sum + row.cleared, 0);
      }
    }
    if (tasks) {
      const today = easternDate(new Date());
      body.dueTasks = taskPages.filter((page) => isDueTask(page, today)).length;
    }
    if (research) {
      const campus = scope.campus;
      const roster = campus
        ? teamPages.filter((page) => onCampus(page, campus, pipelineEmails(campus === "BU" ? buPages : bcPages)))
        : teamPages;
      body.research = await researchProgress(roster);
    }
    return jsonResponse(body);
  } catch {
    return jsonResponse({ error: "Live metrics are temporarily unavailable" }, 503);
  }
}

export async function GET(request?: Request): Promise<Response> {
  const scope = parseJarvisScope(request);
  if (isScoped(scope)) return scopedMetrics(scope);
  try {
    const [pipelinePages, bcPipelinePages, taskPages, teamPages] = await Promise.all([
      queryAllPages(PIPELINE_DATA_SOURCE),
      queryAllPages(BC_PIPELINE_DATA_SOURCE),
      queryAllPages(TASKS_DATA_SOURCE),
      queryAllPages(RESEARCH_TEAM_SOURCE),
    ]);
    const today = easternDate(new Date());
    const campuses = {
      BU: campusPipelineSummary(pipelinePages),
      BC: campusPipelineSummary(bcPipelinePages),
    };
    return jsonResponse({
      totalVolunteers: campuses.BU.total + campuses.BC.total,
      clearedVolunteers: campuses.BU.cleared + campuses.BC.cleared,
      campuses,
      dueTasks: taskPages.filter(page => isDueTask(page, today)).length,
      research: await researchProgress(teamPages),
      updatedAt: new Date().toISOString(),
    });
  } catch {
    return jsonResponse({ error: "Live metrics are temporarily unavailable" }, 503);
  }
}
