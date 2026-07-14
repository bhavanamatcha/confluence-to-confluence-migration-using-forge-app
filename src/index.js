import Resolver from '@forge/resolver';

const resolver = new Resolver();

const PAGE_BATCH_SIZE = 50;
const ATTACHMENT_BATCH_SIZE = 50;
const COMMENT_BATCH_SIZE = 50;
const LIKE_BATCH_SIZE = 50;

class MigrationError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'MigrationError';
    this.details = details;
  }
}

class ConfluenceClient {
  constructor({ siteUrl, email, apiToken }) {
    this.siteUrl = normaliseSiteUrl(siteUrl);
    this.email = email?.trim();
    this.apiToken = apiToken?.trim();

    if (!this.siteUrl || !this.email || !this.apiToken) {
      throw new MigrationError('Site URL, email, and API token are required.');
    }
  }

  async request(path, options = {}) {
    const url = this.resolveUrl(path);
    const headers = {
      Accept: 'application/json',
      Authorization: `Basic ${Buffer.from(`${this.email}:${this.apiToken}`).toString('base64')}`,
      ...(options.headers || {})
    };

    const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData;
    if (options.body && !isFormData && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }

    const requestOptions = {
      method: options.method || 'GET',
      headers,
      body: isFormData || typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
    };

    const response = await fetchWithRetry(url, requestOptions);

    if (!response.ok) {
      const text = await response.text();
      throw new MigrationError(`Confluence request failed: ${response.status} ${response.statusText}`, {
        url: scrubUrl(url),
        status: response.status,
        body: text.slice(0, 1000)
      });
    }

    if (options.responseType === 'arrayBuffer') {
      return response.arrayBuffer();
    }

    if (response.status === 204) {
      return null;
    }

    const text = await response.text();
    return text ? JSON.parse(text) : null;
  }

  resolveUrl(path) {
    if (/^https?:\/\//i.test(path)) {
      const url = new URL(path);
      if (url.hostname !== new URL(this.siteUrl).hostname) {
        throw new MigrationError('Refusing to call a URL outside the configured Confluence site.', {
          url: scrubUrl(path)
        });
      }
      return url.toString();
    }

    if (path.startsWith('/rest/') || path.startsWith('/download/')) {
      return `${this.siteUrl}/wiki${path}`;
    }

    return `${this.siteUrl}${path.startsWith('/') ? path : `/${path}`}`;
  }
}

resolver.define('assessMigration', async ({ payload }) => {
  const plan = buildPlan(payload);
  const source = new ConfluenceClient(plan.source);
  const target = new ConfluenceClient(plan.target);

  await assertReachable(source);
  await assertReachable(target);

  const sourceSpaces = await getSpaces(source, plan.spaceKeys);
  const targetSpaces = await getSpaces(target, plan.spaceKeys, { tolerateMissing: true });
  const spaces = [];

  for (const space of sourceSpaces) {
    const pages = await getPages(source, space.key, { limit: plan.pageLimit });
    const attachmentCounts = plan.includeAttachments
      ? await countPerPage(source, pages, (page) => getAttachments(source, page.id))
      : emptyCounts();
    const commentCounts = plan.includeComments
      ? await countPerPage(source, pages, (page) => getFooterCommentsTree(source, page.id))
      : emptyCounts();
    const reactionCounts = plan.includeReactions
      ? await countReactions(source, pages)
      : emptyCounts();

    spaces.push({
      key: space.key,
      name: space.name,
      existsInTarget: targetSpaces.some((candidate) => candidate.key === space.key),
      pages: pages.length,
      attachments: attachmentCounts.total,
      comments: commentCounts.total,
      reactions: reactionCounts.total,
      warnings: reactionCounts.warnings || [],
      macroWarnings: pages.flatMap((page) => analyseMacros(page)).slice(0, 20)
    });
  }

  return {
    ok: true,
    pageLimit: plan.pageLimit,
    spaces,
    totals: sumAssessment(spaces),
    notes: [
      'Pages are migrated in parent-first order to preserve hierarchy.',
      'Storage-format content is copied directly; known macro identifiers are retained and flagged for review.',
      'Confluence exposes likes as readable metadata, so reactions are captured in the report instead of replayed as original users.'
    ]
  };
});

resolver.define('listSourceSpaces', async ({ payload }) => {
  const source = new ConfluenceClient({
    siteUrl: payload?.sourceSiteUrl,
    email: payload?.sourceEmail,
    apiToken: payload?.sourceApiToken
  });

  await assertReachable(source);

  try {
    const spaces = await getSpaces(source, []);
    return {
      ok: true,
      spaces: spaces
        .map((space) => ({
          key: space.key,
          name: space.name || space.key
        }))
        .sort((left, right) => left.name.localeCompare(right.name))
    };
  } catch (error) {
    if (error.details?.status === 403) {
      throw new MigrationError(
        'The source site allowed sign-in, but returned 403 when listing spaces. You can still continue by typing space keys manually.',
        error.details
      );
    }
    throw error;
  }
});

resolver.define('runMigration', async ({ payload }) => {
  const plan = buildPlan(payload);
  const source = new ConfluenceClient(plan.source);
  const target = new ConfluenceClient(plan.target);
  const report = createReport(plan);

  await assertReachable(source);
  await assertReachable(target);

  const sourceSpaces = await getSpaces(source, plan.spaceKeys);

  for (const sourceSpace of sourceSpaces) {
    const spaceReport = report.spaces[sourceSpace.key] = createSpaceReport(sourceSpace);
    const targetSpace = await ensureSpace(target, sourceSpace, plan.dryRun, spaceReport);
    const sourcePages = await getPages(source, sourceSpace.key, { limit: plan.pageLimit });
    const orderedPages = orderPagesByHierarchy(sourcePages);
    const pageIdMap = new Map();

    for (const sourcePage of orderedPages) {
      const parentId = getMigratedParentId(sourcePage, pageIdMap);
      const migratedPage = await migratePage({
        source,
        target,
        sourcePage,
        targetSpace,
        parentId,
        pageIdMap,
        plan,
        spaceReport
      });

      if (!migratedPage?.id) {
        continue;
      }

      if (plan.includeLabels) {
        await migrateLabels(target, migratedPage.id, sourcePage.metadata?.labels?.results || [], plan.dryRun, spaceReport);
      }

      if (plan.includeAttachments) {
        await migrateAttachments(source, target, sourcePage.id, migratedPage.id, plan.dryRun, spaceReport);
      }

      if (plan.includeComments) {
        await migrateComments(source, target, sourcePage.id, migratedPage.id, plan.dryRun, spaceReport);
      }

      if (plan.includeReactions) {
        await captureReactions(source, sourcePage, migratedPage.id, spaceReport);
      }
    }
  }

  report.finishedAt = new Date().toISOString();
  return report;
});

function buildPlan(payload = {}) {
  const include = payload.include || {};
  const spaceKeys = parseSpaceKeys(payload.spaceKeys);
  if (spaceKeys.length === 0) {
    throw new MigrationError('Enter at least one source space key. Use comma-separated keys for multiple spaces.');
  }

  return {
    dryRun: payload.mode !== 'migrate',
    pageLimit: parsePageLimit(payload.pageLimit),
    spaceKeys,
    source: {
      siteUrl: payload.sourceSiteUrl,
      email: payload.sourceEmail,
      apiToken: payload.sourceApiToken
    },
    target: {
      siteUrl: payload.targetSiteUrl,
      email: payload.targetEmail,
      apiToken: payload.targetApiToken
    },
    includeAttachments: include.attachments !== false,
    includeComments: include.comments !== false,
    includeLabels: include.labels !== false,
    includeReactions: include.reactions !== false,
    includeMacros: include.macros !== false
  };
}

async function fetchWithRetry(url, requestOptions) {
  const maxAttempts = 4;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const response = await fetch(url, requestOptions);
    if (response.status !== 429 || attempt === maxAttempts) {
      return response;
    }

    const retryAfter = Number.parseInt(response.headers.get('retry-after') || '', 10);
    const delayMs = Number.isNaN(retryAfter)
      ? Math.min(1000 * (2 ** attempt), 8000)
      : Math.min(retryAfter * 1000, 10000);

    await sleep(delayMs);
  }

  return fetch(url, requestOptions);
}

function sleep(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

async function assertReachable(client) {
  await client.request('/wiki/rest/api/user/current');
}

async function getSpaces(client, keys, options = {}) {
  if (keys.length > 0) {
    const spaces = [];
    for (const key of keys) {
      try {
        spaces.push(await client.request(`/wiki/rest/api/space/${encodeURIComponent(key)}?expand=description.plain,homepage`));
      } catch (error) {
        if (!options.tolerateMissing) {
          throw error;
        }
      }
    }
    return spaces;
  }

  return getAll(client, '/wiki/rest/api/space?limit=50&expand=description.plain,homepage');
}

async function getPages(client, spaceKey, { limit }) {
  const encodedSpaceKey = encodeURIComponent(spaceKey);
  const pages = await getAll(
    client,
    `/wiki/rest/api/content?spaceKey=${encodedSpaceKey}&type=page&status=current&limit=${PAGE_BATCH_SIZE}&expand=body.storage,ancestors,metadata.labels,version`
  );

  return Number.isInteger(limit) ? pages.slice(0, limit) : pages;
}

async function ensureSpace(target, sourceSpace, dryRun, spaceReport) {
  try {
    const existing = await target.request(`/wiki/rest/api/space/${encodeURIComponent(sourceSpace.key)}?expand=description.plain`);
    spaceReport.actions.push(`Using existing target space ${sourceSpace.key}.`);
    return existing;
  } catch (error) {
    if (error.details?.status !== 404) {
      throw error;
    }
  }

  if (dryRun) {
    spaceReport.actions.push(`Would create target space ${sourceSpace.key}.`);
    return { key: sourceSpace.key, name: sourceSpace.name };
  }

  const created = await target.request('/wiki/rest/api/space', {
    method: 'POST',
    body: {
      key: sourceSpace.key,
      name: sourceSpace.name,
      description: {
        plain: {
          value: sourceSpace.description?.plain?.value || '',
          representation: 'plain'
        }
      }
    }
  });
  spaceReport.created.spaces += 1;
  spaceReport.actions.push(`Created target space ${sourceSpace.key}.`);
  return created;
}

async function migratePage({ target, sourcePage, targetSpace, parentId, pageIdMap, plan, spaceReport }) {
  const storage = plan.includeMacros
    ? transformStorage(sourcePage.body?.storage?.value || '', spaceReport, sourcePage)
    : sourcePage.body?.storage?.value || '';

  if (plan.dryRun) {
    const dryRunId = `dry-run-${sourcePage.id}`;
    pageIdMap.set(String(sourcePage.id), dryRunId);
    spaceReport.created.pages += 1;
    spaceReport.actions.push(`Would create page "${sourcePage.title}".`);
    return { id: dryRunId, title: sourcePage.title };
  }

  const existingPage = await findExistingPage(target, targetSpace.key, sourcePage.title, parentId);
  if (existingPage) {
    pageIdMap.set(String(sourcePage.id), String(existingPage.id));
    spaceReport.reused.pages += 1;
    spaceReport.actions.push(`Reused existing page "${sourcePage.title}".`);
    return existingPage;
  }

  const body = {
    type: 'page',
    title: sourcePage.title,
    space: { key: targetSpace.key },
    body: {
      storage: {
        value: storage,
        representation: 'storage'
      }
    }
  };

  if (parentId) {
    body.ancestors = [{ id: parentId }];
  }

  let created;
  try {
    created = await target.request('/wiki/rest/api/content', {
      method: 'POST',
      body
    });
  } catch (error) {
    if (!isDuplicatePageError(error)) {
      throw error;
    }

    const duplicatePage = await findExistingPage(target, targetSpace.key, sourcePage.title, parentId);
    if (!duplicatePage) {
      throw error;
    }

    pageIdMap.set(String(sourcePage.id), String(duplicatePage.id));
    spaceReport.reused.pages += 1;
    spaceReport.actions.push(`Reused existing duplicate page "${sourcePage.title}".`);
    return duplicatePage;
  }

  pageIdMap.set(String(sourcePage.id), String(created.id));
  spaceReport.created.pages += 1;
  spaceReport.actions.push(`Created page "${sourcePage.title}".`);
  return created;
}

async function findExistingPage(target, spaceKey, title, parentId) {
  const encodedSpaceKey = encodeURIComponent(spaceKey);
  const encodedTitle = encodeURIComponent(title);
  const candidates = await getAll(
    target,
    `/wiki/rest/api/content?spaceKey=${encodedSpaceKey}&type=page&status=current&title=${encodedTitle}&limit=25&expand=ancestors,body.storage,version`
  );

  if (candidates.length === 0) {
    return null;
  }

  if (!parentId) {
    return candidates.find((page) => !getNearestPageAncestor(page)) || candidates[0];
  }

  return candidates.find((page) => {
    const parent = getNearestPageAncestor(page);
    return parent && String(parent.id) === String(parentId);
  }) || candidates[0];
}

function isDuplicatePageError(error) {
  return error.details?.status === 400 && /same TITLE|same title|already exists/i.test(error.details?.body || '');
}

async function migrateLabels(target, targetPageId, labels, dryRun, spaceReport) {
  const migratedLabels = labels
    .filter((label) => label.name)
    .map((label) => ({
      prefix: label.prefix || 'global',
      name: label.name
    }));

  if (migratedLabels.length === 0) {
    return;
  }

  if (!dryRun) {
    await target.request(`/wiki/rest/api/content/${targetPageId}/label`, {
      method: 'POST',
      body: migratedLabels
    });
  }

  spaceReport.created.labels += migratedLabels.length;
}

async function migrateAttachments(source, target, sourcePageId, targetPageId, dryRun, spaceReport) {
  const attachments = await getAttachments(source, sourcePageId);

  for (const attachment of attachments) {
    if (dryRun) {
      spaceReport.created.attachments += 1;
      continue;
    }

    const downloadPath = attachment._links?.download || attachment.downloadLink;
    if (!downloadPath) {
      spaceReport.warnings.push(`Attachment "${attachment.title}" has no downloadable link.`);
      continue;
    }

    const fileBuffer = await source.request(downloadPath, { responseType: 'arrayBuffer' });
    const formData = new FormData();
    formData.append(
      'file',
      new Blob([fileBuffer], { type: attachment.metadata?.mediaType || attachment.mediaType || 'application/octet-stream' }),
      attachment.title
    );
    formData.append('minorEdit', 'true');
    formData.append('comment', `Migrated from source attachment ${attachment.id}.`);

    await target.request(`/wiki/rest/api/content/${targetPageId}/child/attachment`, {
      method: 'POST',
      headers: {
        'X-Atlassian-Token': 'no-check'
      },
      body: formData
    });

    spaceReport.created.attachments += 1;
  }
}

async function migrateComments(source, target, sourcePageId, targetPageId, dryRun, spaceReport) {
  const comments = await getFooterCommentsTree(source, sourcePageId);
  const orderedComments = orderCommentsByThread(comments);
  const commentIdMap = new Map();

  for (const comment of orderedComments) {
    const parentCommentId = comment.parentCommentId ? commentIdMap.get(String(comment.parentCommentId)) : null;

    if (dryRun) {
      commentIdMap.set(String(comment.id), `dry-run-comment-${comment.id}`);
      spaceReport.created.comments += 1;
      continue;
    }

    const payload = {
      body: {
        representation: 'storage',
        value: comment.body?.storage?.value || ''
      }
    };

    if (parentCommentId) {
      payload.parentCommentId = parentCommentId;
    } else {
      payload.pageId = String(targetPageId);
    }

    const created = await target.request('/wiki/api/v2/footer-comments', {
      method: 'POST',
      body: payload
    });

    commentIdMap.set(String(comment.id), String(created.id));
    spaceReport.created.comments += 1;
  }
}

async function captureReactions(source, sourcePage, targetPageId, spaceReport) {
  const reactionResult = await getPageLikesSafe(source, sourcePage.id);
  if (reactionResult.warning) {
    pushUnique(spaceReport.warnings, reactionResult.warning);
    return;
  }

  const likes = reactionResult.likes;
  if (likes.length === 0) {
    return;
  }

  spaceReport.created.reactions += likes.length;
  spaceReport.reactions.push({
    sourcePageId: sourcePage.id,
    targetPageId,
    pageTitle: sourcePage.title,
    count: likes.length,
    accountIds: likes.map((like) => getLikeAccountId(like)).filter(Boolean)
  });
}

async function getAttachments(client, pageId) {
  return getAll(
    client,
    `/wiki/rest/api/content/${pageId}/child/attachment?limit=${ATTACHMENT_BATCH_SIZE}&expand=metadata,version`
  );
}

async function getFooterCommentsTree(client, pageId) {
  const roots = await getAll(
    client,
    `/wiki/api/v2/pages/${pageId}/footer-comments?limit=${COMMENT_BATCH_SIZE}&body-format=storage&sort=created-date`
  );
  const allComments = new Map();

  for (const root of roots) {
    allComments.set(String(root.id), root);
    const children = await getCommentChildren(client, root.id);
    for (const child of children) {
      allComments.set(String(child.id), child);
    }
  }

  return [...allComments.values()];
}

async function getCommentChildren(client, commentId) {
  const directChildren = await getAll(
    client,
    `/wiki/api/v2/footer-comments/${commentId}/children?limit=${COMMENT_BATCH_SIZE}&body-format=storage&sort=created-date`
  );
  const allChildren = [];

  for (const child of directChildren) {
    allChildren.push(child);
    const nestedChildren = await getCommentChildren(client, child.id);
    allChildren.push(...nestedChildren);
  }

  return allChildren;
}

async function getPageLikes(client, pageId) {
  const paths = [
    `/wiki/api/v2/pages/${pageId}/likes/users?limit=${LIKE_BATCH_SIZE}`,
    `/wiki/api/v2/pages/${pageId}/likes?limit=${LIKE_BATCH_SIZE}`
  ];

  for (const path of paths) {
    try {
      const likes = await getAll(client, path);
      if (likes.length > 0) {
        return likes;
      }
    } catch (error) {
      if (error.details?.status === 404) {
        continue;
      }
      throw error;
    }
  }

  return [];
}

async function getPageLikesSafe(client, pageId) {
  try {
    return {
      likes: await getPageLikes(client, pageId),
      warning: ''
    };
  } catch (error) {
    if (isReactionReadUnsupported(error)) {
      return {
        likes: [],
        warning: `Skipped reactions for page ${pageId} because the source site did not allow the likes API (${error.details?.status || 'unknown status'}).`
      };
    }
    throw error;
  }
}

async function countReactions(client, pages) {
  let total = 0;
  const warnings = [];

  for (const page of pages) {
    const reactionResult = await getPageLikesSafe(client, page.id);
    total += reactionResult.likes.length;
    if (reactionResult.warning) {
      pushUnique(warnings, reactionResult.warning);
    }
  }

  return { total, warnings };
}

function isReactionReadUnsupported(error) {
  return [400, 403, 405, 501].includes(error.details?.status);
}

function getLikeAccountId(like) {
  if (!like) {
    return '';
  }

  if (typeof like === 'string') {
    return like;
  }

  return like.accountId || like.user?.accountId || '';
}

async function getAll(client, firstPath) {
  const results = [];
  let nextPath = firstPath;
  let guard = 0;

  while (nextPath && guard < 200) {
    const page = await client.request(nextPath);
    const pageResults = getPageResults(page);
    results.push(...pageResults);

    nextPath = getNextPageLink(page);
    guard += 1;
  }

  return results;
}

async function countPerPage(client, pages, loader) {
  let total = 0;
  for (const page of pages) {
    const items = await loader(page);
    total += items.length;
  }
  return { total };
}

function emptyCounts() {
  return { total: 0, warnings: [] };
}

function orderPagesByHierarchy(pages) {
  const pending = [...pages];
  const ordered = [];
  const seen = new Set();

  while (pending.length > 0) {
    const index = pending.findIndex((page) => {
      const parent = getNearestPageAncestor(page);
      return !parent || !pending.some((candidate) => String(candidate.id) === String(parent.id)) || seen.has(String(parent.id));
    });

    const [page] = pending.splice(index === -1 ? 0 : index, 1);
    ordered.push(page);
    seen.add(String(page.id));
  }

  return ordered;
}

function orderCommentsByThread(comments) {
  const pending = [...comments];
  const ordered = [];
  const seen = new Set();

  while (pending.length > 0) {
    const index = pending.findIndex((comment) => {
      return !comment.parentCommentId || seen.has(String(comment.parentCommentId));
    });

    const [comment] = pending.splice(index === -1 ? 0 : index, 1);
    ordered.push(comment);
    seen.add(String(comment.id));
  }

  return ordered;
}

function getMigratedParentId(sourcePage, pageIdMap) {
  const parent = getNearestPageAncestor(sourcePage);
  return parent ? pageIdMap.get(String(parent.id)) : null;
}

function getNearestPageAncestor(page) {
  const ancestors = page.ancestors || [];
  return [...ancestors].reverse().find((ancestor) => ancestor.type === 'page') || null;
}

function transformStorage(storage, spaceReport, page) {
  const macros = analyseMacros(page);
  for (const macro of macros) {
    spaceReport.macroWarnings.push(macro);
  }

  return storage;
}

function analyseMacros(page) {
  const storage = page.body?.storage?.value || '';
  const matches = [...storage.matchAll(/<ac:structured-macro[^>]+ac:name="([^"]+)"/g)];
  return matches.map((match) => ({
    pageId: page.id,
    pageTitle: page.title,
    macro: match[1],
    action: 'retained-storage-format'
  }));
}

function createReport(plan) {
  return {
    ok: true,
    mode: plan.dryRun ? 'dry-run' : 'migrate',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    options: {
      pageLimit: plan.pageLimit,
      includeAttachments: plan.includeAttachments,
      includeComments: plan.includeComments,
      includeLabels: plan.includeLabels,
      includeReactions: plan.includeReactions,
      includeMacros: plan.includeMacros
    },
    spaces: {}
  };
}

function createSpaceReport(space) {
  return {
    key: space.key,
    name: space.name,
    created: {
      spaces: 0,
      pages: 0,
      attachments: 0,
      comments: 0,
      labels: 0,
      reactions: 0
    },
    reused: {
      pages: 0
    },
    actions: [],
    warnings: [],
    macroWarnings: [],
    reactions: []
  };
}

function getPageResults(page) {
  if (Array.isArray(page)) {
    return page;
  }

  if (Array.isArray(page?.results)) {
    return page.results;
  }

  if (Array.isArray(page?.users)) {
    return page.users;
  }

  if (Array.isArray(page?.likes)) {
    return page.likes;
  }

  if (Array.isArray(page?.items)) {
    return page.items;
  }

  return [];
}

function getNextPageLink(page) {
  return page?._links?.next || page?.next || null;
}

function pushUnique(items, value) {
  if (value && !items.includes(value)) {
    items.push(value);
  }
}

function sumAssessment(spaces) {
  return spaces.reduce(
    (totals, space) => ({
      spaces: totals.spaces + 1,
      pages: totals.pages + space.pages,
      attachments: totals.attachments + space.attachments,
      comments: totals.comments + space.comments,
      reactions: totals.reactions + space.reactions
    }),
    { spaces: 0, pages: 0, attachments: 0, comments: 0, reactions: 0 }
  );
}

function parseSpaceKeys(value) {
  return String(value || '')
    .split(',')
    .map((key) => key.trim())
    .filter(Boolean);
}

function clampInteger(value, min, max, fallback) {
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed)) {
    return fallback;
  }
  return Math.min(Math.max(parsed, min), max);
}

function parsePageLimit(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  return clampInteger(value, 1, 500, null);
}

function normaliseSiteUrl(value) {
  const trimmed = String(value || '').trim().replace(/\/$/, '');
  if (!trimmed) {
    return '';
  }

  const url = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`);
  if (!url.hostname.endsWith('.atlassian.net')) {
    throw new MigrationError('Only *.atlassian.net Confluence Cloud sites are allowed by this Forge app.');
  }
  return `${url.protocol}//${url.hostname}`;
}

function scrubUrl(value) {
  const url = new URL(value);
  url.username = '';
  url.password = '';
  return url.toString();
}

export const handler = resolver.getDefinitions();
