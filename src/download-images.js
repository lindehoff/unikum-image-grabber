import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import "dotenv/config";
import { chromium, request as playwrightRequest } from "playwright";

const START_URL = "https://start.unikum.net";
const ROOT_DIR = process.cwd();
const PROFILE_DIR = path.join(ROOT_DIR, ".playwright-profile");
const DOWNLOADS_DIR = path.join(ROOT_DIR, "downloads");
const SESSION_FILE = path.join(ROOT_DIR, ".session.json");
const REGISTRY_FILE = path.join(DOWNLOADS_DIR, "download-registry.json");
const CHILD_NAME = (process.env.UNIKUM_CHILD_NAME || "Child").trim();
const CHILD_SLUG = sanitizeSegment(process.env.UNIKUM_CHILD_SLUG || CHILD_NAME, "child");
const CHILD_SPECIFIC_DIR = sanitizeSegment(process.env.UNIKUM_CHILD_SPECIFIC_DIR || "child-specific", "child-specific");
const CLASS_UPDATES_DIR = sanitizeSegment(process.env.UNIKUM_CLASS_UPDATES_DIR || "class-updates", "class-updates");
const LOCATION_LATITUDE = parseOptionalNumber(process.env.UNIKUM_LOCATION_LATITUDE);
const LOCATION_LONGITUDE = parseOptionalNumber(process.env.UNIKUM_LOCATION_LONGITUDE);
const LOCATION_NAME = (process.env.UNIKUM_LOCATION_NAME || "").trim();

function sanitizeSegment(value, fallback = "file") {
  const normalized = (value || "").trim().replace(/\s+/g, "-").toLowerCase();
  const safe = normalized.replace(/[^a-z0-9._-]/g, "").replace(/-+/g, "-");
  return safe || fallback;
}

function parseOptionalNumber(value) {
  if (value == null || String(value).trim() === "") {
    return null;
  }

  const parsed = Number.parseFloat(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function isImageUrl(url) {
  return /\.(avif|bmp|gif|heic|heif|jpe?g|png|svg|webp)(?:$|[?#])/i.test(url);
}

function extensionFromContentType(contentType) {
  if (!contentType) {
    return ".bin";
  }

  const type = contentType.split(";")[0].trim().toLowerCase();
  const mapping = new Map([
    ["image/jpeg", ".jpg"],
    ["image/png", ".png"],
    ["image/webp", ".webp"],
    ["image/gif", ".gif"],
    ["image/svg+xml", ".svg"],
    ["image/avif", ".avif"],
    ["image/bmp", ".bmp"],
    ["image/heic", ".heic"],
    ["image/heif", ".heif"]
  ]);

  return mapping.get(type) || ".bin";
}

function filenameFromUrl(url, fallbackPrefix, fallbackExtension) {
  try {
    const parsed = new URL(url);
    const basename = path.basename(parsed.pathname);
    if (basename && basename.includes(".")) {
      return sanitizeSegment(basename, `${fallbackPrefix}${fallbackExtension}`);
    }
  } catch {
    return `${fallbackPrefix}${fallbackExtension}`;
  }

  return `${fallbackPrefix}${fallbackExtension}`;
}

function formatExifDate(date) {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  const seconds = String(date.getUTCSeconds()).padStart(2, "0");
  return `${year}:${month}:${day} ${hours}:${minutes}:${seconds}`;
}

function getIsoWeek(date) {
  const target = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNumber = target.getUTCDay() || 7;
  target.setUTCDate(target.getUTCDate() + 4 - dayNumber);
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
  return Math.ceil((((target - yearStart) / 86400000) + 1) / 7);
}

function getIsoWeekDate(year, week, dayOfWeek = 3) {
  const januaryFourth = new Date(Date.UTC(year, 0, 4));
  const januaryFourthDay = januaryFourth.getUTCDay() || 7;
  const weekStart = new Date(januaryFourth);
  weekStart.setUTCDate(januaryFourth.getUTCDate() - januaryFourthDay + 1 + ((week - 1) * 7));
  weekStart.setUTCDate(weekStart.getUTCDate() + (dayOfWeek - 1));
  weekStart.setUTCHours(12, 0, 0, 0);
  return weekStart;
}

function parseWeekTitle(title) {
  const match = String(title || "").trim().match(/^(?:vecka\.?|v\.?)\s*(\d{1,2})\b/i);
  if (!match) {
    return null;
  }

  return Number.parseInt(match[1], 10);
}

function inferEffectiveDate(rawPost) {
  const fallbackValue = rawPost.published || rawPost.lastEdited || rawPost.created || null;
  const fallbackDate = fallbackValue ? new Date(fallbackValue) : new Date();
  const safeFallbackDate = Number.isNaN(fallbackDate.valueOf()) ? new Date() : fallbackDate;
  const weekNumber = parseWeekTitle(rawPost.title);

  if (!weekNumber) {
    return {
      date: safeFallbackDate,
      source: "published",
      weekNumber: null
    };
  }

  const publishedWeek = getIsoWeek(safeFallbackDate);
  let year = safeFallbackDate.getUTCFullYear();
  if (weekNumber > publishedWeek + 1) {
    year -= 1;
  }

  return {
    date: getIsoWeekDate(year, weekNumber, 3),
    source: "week-title",
    weekNumber
  };
}

function detectPostCategory(rawPost) {
  return parseWeekTitle(rawPost.title) ? CLASS_UPDATES_DIR : CHILD_SPECIFIC_DIR;
}

function buildApproximateImageDate(publishedValue, index) {
  const publishedDate = publishedValue instanceof Date ? publishedValue : (publishedValue ? new Date(publishedValue) : new Date());
  const date = Number.isNaN(publishedDate.valueOf()) ? new Date() : new Date(publishedDate);
  date.setUTCSeconds(date.getUTCSeconds() + index);
  return date;
}

function buildImageBaseName(blogPost, figure, index, extension) {
  const publishedDate = blogPost.effectiveDate ? new Date(blogPost.effectiveDate) : null;
  const dateSegment = publishedDate && !Number.isNaN(publishedDate.valueOf())
    ? publishedDate.toISOString().slice(0, 10)
    : "unknown-date";
  const sequence = String(index + 1).padStart(2, "0");
  const subjectSegment = blogPost.category === CHILD_SPECIFIC_DIR ? CHILD_SLUG : "class-update";
  const titleSegment = sanitizeSegment(blogPost.title, `blogpost-${blogPost.blogId}`);
  const captionSegment = sanitizeSegment(figure.caption, "photo");
  return `${dateSegment}-${subjectSegment}-${titleSegment}-${sequence}-${captionSegment}${extension}`;
}

function extractSummaryFromHtml(contentHtml) {
  const paragraphMatches = [...String(contentHtml || "").matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)];
  const text = paragraphMatches
    .map((match) => match[1])
    .join(" ")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();

  return text;
}

function buildPostUrl(pid, blogId) {
  return `${START_URL}/unikum/viewBlog.html?__pid=${pid}#/blogpost/${blogId}`;
}

function normalizeBlogPost(rawPost, pid, fallbackPageUrl) {
  const effectiveDate = inferEffectiveDate(rawPost);
  const category = detectPostCategory(rawPost);

  return {
    pid,
    blogId: String(rawPost.id),
    pageUrl: fallbackPageUrl || buildPostUrl(pid, rawPost.id),
    title: rawPost.title || "Untitled",
    published: rawPost.published || rawPost.lastEdited || rawPost.created || null,
    lastEdited: rawPost.lastEdited || rawPost.published || rawPost.created || null,
    effectiveDate: effectiveDate.date.toISOString(),
    effectiveDateSource: effectiveDate.source,
    weekNumber: effectiveDate.weekNumber,
    category,
    author: rawPost.author?.name || null,
    summary: extractSummaryFromHtml(rawPost.contentHTML || ""),
    figures: extractFiguresFromContentHtml(rawPost.contentHTML || "", fallbackPageUrl || buildPostUrl(pid, rawPost.id)),
    contentFiles: Array.isArray(rawPost.contentFiles)
      ? rawPost.contentFiles
          .map((file) => file?.path)
          .filter(Boolean)
          .map((url) => ({ url, caption: "" }))
      : [],
    ingressImage: rawPost.ingressImage?.path ? { url: rawPost.ingressImage.path, caption: "" } : null
  };
}

function extractFiguresFromContentHtml(contentHtml, baseUrl) {
  const figureBlocks = [...String(contentHtml || "").matchAll(/<figure[\s\S]*?<\/figure>/gi)].map((match) => match[0]);

  return figureBlocks
    .map((block) => {
      const src = block.match(/<img[^>]*src="([^"]+)"/i)?.[1];
      if (!src) {
        return null;
      }

      const rawCaption = block.match(/<figcaption[^>]*>([\s\S]*?)<\/figcaption>/i)?.[1] || "";
      return {
        url: new URL(src, baseUrl).href,
        caption: String(rawCaption)
          .replace(/<[^>]+>/g, " ")
          .replace(/&nbsp;/g, " ")
          .replace(/&amp;/g, "&")
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/\s+/g, " ")
          .trim()
      };
    })
    .filter(Boolean);
}

function collectUniqueFigures(blogPost) {
  const figures = [];
  const seenUrls = new Set();

  for (const figure of [...blogPost.figures, ...blogPost.contentFiles, blogPost.ingressImage].filter(Boolean)) {
    if (seenUrls.has(figure.url)) {
      continue;
    }

    seenUrls.add(figure.url);
    figures.push(figure);
  }

  return figures;
}

async function loadRegistry() {
  try {
    const text = await fs.readFile(REGISTRY_FILE, "utf8");
    return JSON.parse(text);
  } catch {
    return { blogs: {} };
  }
}

async function saveRegistry(registry) {
  await fs.writeFile(REGISTRY_FILE, JSON.stringify(registry, null, 2));
}

async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function shouldSkipBlogPost(registry, blogPost) {
  const entry = registry.blogs?.[blogPost.blogId];
  if (!entry) {
    return false;
  }

  if (entry.category !== blogPost.category) {
    return false;
  }

  if (entry.lastEdited !== blogPost.lastEdited) {
    return false;
  }

  if (!entry.outputDir) {
    return false;
  }

  return pathExists(entry.outputDir);
}

function buildXmpSidecarContent({ blogPost, figure, filename, approximateDate }) {
  const isoDate = approximateDate.toISOString();
  const exifDate = formatExifDate(approximateDate);
  const description = figure.caption || blogPost.summary || `Unikum larlogg: ${blogPost.title}`;
  const title = `${blogPost.title} ${String(figure.sequence).padStart(2, "0")}`;
  const optionalLocationFields = [];

  if (LOCATION_LATITUDE != null && LOCATION_LONGITUDE != null) {
    optionalLocationFields.push(`      <exif:GPSLatitude>${LOCATION_LATITUDE}</exif:GPSLatitude>`);
    optionalLocationFields.push(`      <exif:GPSLongitude>${LOCATION_LONGITUDE}</exif:GPSLongitude>`);
  }

  if (LOCATION_NAME) {
    optionalLocationFields.push(`      <xmp:Label>${escapeXml(LOCATION_NAME)}</xmp:Label>`);
  }

  return `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description
      rdf:about=""
      xmlns:dc="http://purl.org/dc/elements/1.1/"
      xmlns:exif="http://ns.adobe.com/exif/1.0/"
      xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"
      xmlns:xmp="http://ns.adobe.com/xap/1.0/">
      <dc:title>
        <rdf:Alt>
          <rdf:li xml:lang="x-default">${escapeXml(title)}</rdf:li>
        </rdf:Alt>
      </dc:title>
      <dc:description>
        <rdf:Alt>
          <rdf:li xml:lang="x-default">${escapeXml(description)}</rdf:li>
        </rdf:Alt>
      </dc:description>
      <photoshop:DateCreated>${escapeXml(isoDate)}</photoshop:DateCreated>
      <xmp:CreateDate>${escapeXml(isoDate)}</xmp:CreateDate>
      <exif:DateTimeOriginal>${escapeXml(exifDate)}</exif:DateTimeOriginal>
${optionalLocationFields.join("\n")}${optionalLocationFields.length ? "\n" : ""}      <xmp:MetadataDate>${escapeXml(new Date().toISOString())}</xmp:MetadataDate>
      <xmp:Nickname>${escapeXml(filename)}</xmp:Nickname>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>
`;
}

async function ensureDir(dirPath) {
  await fs.mkdir(dirPath, { recursive: true });
}

async function prompt(promptText) {
  const rl = readline.createInterface({ input, output });
  try {
    return await rl.question(promptText);
  } finally {
    rl.close();
  }
}

async function loadSession() {
  try {
    const text = await fs.readFile(SESSION_FILE, "utf8");
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function saveSession(context, page) {
  const session = {
    lastPageUrl: page.url(),
    savedAt: new Date().toISOString(),
    storageState: await context.storageState()
  };

  await fs.writeFile(SESSION_FILE, JSON.stringify(session, null, 2));
}

async function getCurrentBlogPost(page) {
  return page.evaluate(async () => {
    const pid = new URLSearchParams(window.location.search).get("__pid");
    const match = window.location.hash.match(/\/blogpost\/(\d+)/);
    const blogId = match ? match[1] : null;

    if (!pid || !blogId) {
      return null;
    }

    const response = await fetch(`/unikum/blog/getBlogEntry.ajax?blogId=${blogId}&pid=${pid}`, {
      credentials: "include"
    });

    if (!response.ok) {
      throw new Error(`Failed to load blog post ${blogId}: ${response.status()}`);
    }

    const data = await response.json();
    return { pid, data, pageUrl: window.location.href };
  });
}

async function getAllBlogPosts(page) {
  return page.evaluate(async () => {
    const pid = new URLSearchParams(window.location.search).get("__pid");
    const response = await fetch(`/unikum/blog/getBlog.ajax?pid=${pid}&first=500`, {
      credentials: "include"
    });

    if (!response.ok) {
      throw new Error(`Failed to load blog list: ${response.status}`);
    }

    const data = await response.json();
    return {
      pid,
      list: Array.isArray(data.list) ? data.list : []
    };
  });
}

async function downloadBlogPost(context, blogPost, registry) {
  const uniqueFigures = collectUniqueFigures(blogPost);

  const publishedDate = blogPost.effectiveDate ? new Date(blogPost.effectiveDate) : null;
  const publishedSegment = publishedDate && !Number.isNaN(publishedDate.valueOf())
    ? publishedDate.toISOString().slice(0, 10)
    : "unknown-date";
  const outputDir = path.join(
    DOWNLOADS_DIR,
    blogPost.category,
    `${publishedSegment}-${sanitizeSegment(blogPost.title, `blogpost-${blogPost.blogId}`)}`
  );
  await ensureDir(outputDir);

  const manifest = [];
  if (uniqueFigures.length > 0) {
    const api = await playwrightRequest.newContext({
      storageState: await context.storageState(),
      extraHTTPHeaders: {
        referer: blogPost.pageUrl
      }
    });

    for (const [index, figure] of uniqueFigures.entries()) {
      const response = await api.get(figure.url, { failOnStatusCode: false });
      if (!response.ok()) {
        console.warn(`Skipping ${figure.url} (${response.status()})`);
        continue;
      }

      const contentType = response.headers()["content-type"] || "";
      if (!contentType.startsWith("image/")) {
        console.warn(`Skipping ${figure.url} because it is not an image response.`);
        continue;
      }

      const extension = extensionFromContentType(contentType);
      const approximateDate = buildApproximateImageDate(blogPost.effectiveDate, index);
      const sequence = index + 1;
      const filename = buildImageBaseName(blogPost, { ...figure, sequence }, index, extension);
      const targetPath = path.join(outputDir, filename);
      const sidecarPath = `${targetPath}.xmp`;

      await fs.writeFile(targetPath, await response.body());
      await fs.utimes(targetPath, approximateDate, approximateDate);
      await fs.writeFile(
        sidecarPath,
        buildXmpSidecarContent({
          blogPost,
          figure: { ...figure, sequence },
          filename,
          approximateDate
        })
      );
      manifest.push({
        filename,
        url: figure.url,
        caption: figure.caption,
        contentType,
        approximateDate: approximateDate.toISOString(),
        sidecar: path.basename(sidecarPath),
        latitude: LOCATION_LATITUDE,
        longitude: LOCATION_LONGITUDE,
        childName: CHILD_NAME
      });
      console.log(`Saved ${filename}`);
    }

    await api.dispose();
  } else {
    console.log(`No images found for ${blogPost.blogId}; saving text and metadata only.`);
  }

  const summaryPath = path.join(outputDir, "summary.txt");
  const notesPath = path.join(outputDir, "post.txt");
  await fs.writeFile(summaryPath, `${blogPost.summary || blogPost.title}\n`);
  await fs.writeFile(
    notesPath,
    [
      `Title: ${blogPost.title}`,
      `Blog ID: ${blogPost.blogId}`,
      `Category: ${blogPost.category}`,
      `Author: ${blogPost.author || "Unknown"}`,
      `Published: ${blogPost.published || "Unknown"}`,
      `Last Edited: ${blogPost.lastEdited || "Unknown"}`,
      `Effective Date: ${blogPost.effectiveDate}`,
      `Effective Date Source: ${blogPost.effectiveDateSource}`,
      `Week Number: ${blogPost.weekNumber || "N/A"}`,
      `URL: ${blogPost.pageUrl}`,
      "",
      "Summary:",
      blogPost.summary || ""
    ].join("\n")
  );

  await fs.writeFile(
    path.join(outputDir, "manifest.json"),
    JSON.stringify(
      {
        blogId: blogPost.blogId,
        title: blogPost.title,
        category: blogPost.category,
        author: blogPost.author,
        published: blogPost.published,
        lastEdited: blogPost.lastEdited,
        effectiveDate: blogPost.effectiveDate,
        effectiveDateSource: blogPost.effectiveDateSource,
        weekNumber: blogPost.weekNumber,
        pageUrl: blogPost.pageUrl,
        summary: blogPost.summary,
        savedAt: new Date().toISOString(),
        files: manifest
      },
      null,
      2
    )
  );

  registry.blogs[blogPost.blogId] = {
    title: blogPost.title,
    category: blogPost.category,
    published: blogPost.published,
    lastEdited: blogPost.lastEdited,
    effectiveDate: blogPost.effectiveDate,
    effectiveDateSource: blogPost.effectiveDateSource,
    outputDir,
    imageCount: manifest.length,
    summaryPath,
    downloadedAt: new Date().toISOString()
  };
  await saveRegistry(registry);

  console.log(`Saved ${manifest.length} images to ${outputDir}`);
  return { skipped: false, imageCount: manifest.length, outputDir };
}

async function downloadCurrentBlogPost(context, page, registry) {
  await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
  const current = await getCurrentBlogPost(page);

  if (!current) {
    console.error("The current page is not a single blog post.");
    console.error("Open one post so the URL contains #/blogpost/<id>, then run download again.");
    return;
  }

  const blogPost = normalizeBlogPost(current.data, current.pid, current.pageUrl);
  return downloadBlogPost(context, blogPost, registry);
}

async function downloadAllBlogPosts(context, page, registry) {
  await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
  const result = await getAllBlogPosts(page);
  const blogPosts = result.list.map((rawPost) => normalizeBlogPost(rawPost, result.pid));

  let downloaded = 0;
  let skipped = 0;
  let totalImages = 0;

  for (const blogPost of blogPosts) {
    if (await shouldSkipBlogPost(registry, blogPost)) {
      skipped += 1;
      console.log(`Skipping ${blogPost.blogId} (${blogPost.title}) because it is already downloaded.`);
      continue;
    }

    console.log(`Downloading ${blogPost.blogId} (${blogPost.title})`);
    const downloadResult = await downloadBlogPost(context, blogPost, registry);
    if (!downloadResult?.skipped) {
      downloaded += 1;
      totalImages += downloadResult?.imageCount || 0;
    }
  }

  console.log(`Processed ${blogPosts.length} posts: downloaded ${downloaded}, skipped ${skipped}, saved ${totalImages} images.`);
}

async function openInitialPage(page, savedSession) {
  const currentUrl = page.url();
  if (currentUrl && currentUrl !== "about:blank") {
    return;
  }

  const targetUrl = savedSession?.lastPageUrl || START_URL;
  await page.goto(targetUrl, { waitUntil: "domcontentloaded" });
}

async function main() {
  await ensureDir(PROFILE_DIR);
  await ensureDir(DOWNLOADS_DIR);

  const savedSession = await loadSession();
  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false,
    viewport: { width: 1440, height: 1080 }
  });
  const page = context.pages()[0] || (await context.newPage());

  await openInitialPage(page, savedSession);

  console.log("A browser window is open.");
  console.log("Log in with BankID if needed.");
  console.log("Open one specific blog post so the URL contains #/blogpost/<id>, or stay on the list page to download everything.");
  console.log("The script tracks downloaded blog posts in downloads/download-registry.json.");

  const registry = await loadRegistry();

  while (true) {
    await saveSession(context, page);
    const answer = (await prompt("\nPress Enter to download the current view, type all to download all posts from the list page, n to keep navigating, or q to save and quit: ")).trim().toLowerCase();

    if (answer === "q") {
      break;
    }

    if (answer === "n") {
      console.log("Navigate in the browser, then press Enter when the post you want is open.");
      continue;
    }

    if (answer === "all") {
      await downloadAllBlogPosts(context, page, registry);
      continue;
    }

    if (page.url().includes("#/blogpost/")) {
      await downloadCurrentBlogPost(context, page, registry);
      continue;
    }

    await downloadAllBlogPosts(context, page, registry);
  }

  await saveSession(context, page);
  await context.close();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});