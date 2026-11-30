import mammoth from 'mammoth';
import { RepoConfig, StudyDocument } from '../types/study';
import {
  addSyncLog,
  deleteRemovedDocuments,
  getDocumentsByRepo,
  saveDocuments,
  saveRepo,
} from './storage';

export interface SyncProgressInfo {
  phase: 'checking' | 'downloading' | 'parsing' | 'saving';
  completed: number;
  total: number;
  currentFile?: string;
}

export interface SyncResult {
  repo: RepoConfig;
  totalFiles: number;
  filesUpdated: number;
  upToDate: boolean;
}

export interface ParsedGitHubInput {
  owner: string;
  repo: string;
  branch: string;
  docsPath: string;
  path: string;
}

const ALLOWED_EXTS = ['.md', '.markdown', '.txt', '.html', '.htm', '.docx', '.pdf'];

export function parseGitHubInput(input: string): ParsedGitHubInput | null {
  if (typeof input !== 'string') return null;
  const cleaned = input.trim().replace(/\/+$/, '');
  if (!cleaned) return null;

  const shortMatch = cleaned.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/(.*))?$/);
  if (shortMatch && !cleaned.includes('github.com')) {
    const p = shortMatch[3] || '';
    return {
      owner: shortMatch[1],
      repo: shortMatch[2],
      branch: 'main',
      docsPath: p,
      path: p,
    };
  }

  try {
    const url = new URL(cleaned.startsWith('http') ? cleaned : `https://${cleaned}`);
    if (!url.hostname.includes('github.com')) return null;
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length < 2) return null;

    const owner = parts[0];
    const repo = parts[1].replace(/\.git$/, '');
    let branch = 'main';
    let docsPath = '';

    if (parts.length >= 4 && (parts[2] === 'tree' || parts[2] === 'blob')) {
      branch = parts[3] || 'main';
      docsPath = parts.slice(4).join('/');
    } else if (parts.length > 2) {
      docsPath = parts.slice(2).join('/');
    }

    return { owner, repo, branch, docsPath, path: docsPath };
  } catch {
    return null;
  }
}

function inferSubject(repoName: string, filePath: string): { subject: string; subjectSlug: string } {
  const combined = `${repoName}/${filePath}`.toLowerCase();
  const map: Array<[RegExp, string]> = [
    [/soc|social/, 'Social Studies'],
    [/nep/, 'Nepali'],
    [/eng/, 'English'],
    [/math/, 'Mathematics'],
    [/phy/, 'Physics'],
    [/chem/, 'Chemistry'],
    [/bio/, 'Biology'],
    [/comp|\bcs\b/, 'Computer Science'],
    [/econ/, 'Economics'],
    [/acc/, 'Accountancy'],
  ];

  for (const [re, name] of map) {
    if (re.test(combined)) {
      return {
        subject: name,
        subjectSlug: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      };
    }
  }
  return { subject: 'General Notes', subjectSlug: 'general-notes' };
}

function formatTitle(fileName: string): string {
  return fileName
    .replace(/\.[^.]+$/, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractOrderIndex(fileName: string, fallback: number): number {
  const m = fileName.match(/(\d+)/);
  return m ? parseInt(m[1], 10) : 1000 + fallback;
}

function estimateReadTime(text: string): number {
  const plain = text.replace(/<[^>]+>/g, ' ').trim();
  const words = plain ? plain.split(/\s+/).length : 0;
  return Math.max(1, Math.round(words / 180));
}

function decodeQuotedPrintableUtf8(str: string): string {
  const cleaned = str.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(cleaned.slice(i + 1, i + 3))) {
      bytes.push(parseInt(cleaned.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const code = cleaned.charCodeAt(i);
      if (code < 128) {
        bytes.push(code);
      } else {
        encoder.encode(cleaned[i]).forEach((b) => bytes.push(b));
      }
    }
  }
  return new TextDecoder('utf-8').decode(new Uint8Array(bytes));
}

function extractBodyFromHtmlOrMht(raw: string): string {
  let content = raw;

  if (/Content-Type:\s*text\/html/i.test(raw)) {
    const htmlPartMatch = raw.match(
      /Content-Type:\s*text\/html[\s\S]*?(?:\r?\n\r?\n)([\s\S]*?)(?:\r?\n--[A-Za-z0-9=_.-]+|$)/i
    );
    const headerBlock = raw.slice(0, raw.search(/\r?\n\r?\n/) + 4);
    const partSlice = htmlPartMatch ? htmlPartMatch[0] : raw;
    const bodyStart = partSlice.search(/\r?\n\r?\n/);
    const partHeaders = bodyStart >= 0 ? partSlice.slice(0, bodyStart) : headerBlock;
    const partPayload = bodyStart >= 0 ? partSlice.slice(bodyStart).trim() : raw;

    if (/Content-Transfer-Encoding:\s*base64/i.test(partHeaders)) {
      try {
        const b64 = partPayload.replace(/\s+/g, '');
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        content = new TextDecoder('utf-8').decode(bytes);
      } catch {
        content = partPayload;
      }
    } else if (/Content-Transfer-Encoding:\s*quoted-printable/i.test(partHeaders)) {
      content = decodeQuotedPrintableUtf8(partPayload);
    } else {
      content = partPayload;
    }
  }

  const bodyMatch = content.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const body = bodyMatch ? bodyMatch[1] : content;
  return body
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();
}

async function inflateRawBytes(compressed: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream('deflate-raw' as CompressionFormat);
  const writer = ds.writable.getWriter();
  await writer.write(new Uint8Array(compressed));
  await writer.close();
  const ab = await new Response(ds.readable).arrayBuffer();
  return new Uint8Array(ab);
}

async function extractZipTextEntries(buffer: ArrayBuffer): Promise<Record<string, string>> {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  const decoder = new TextDecoder('utf-8');
  const entries: Record<string, string> = {};

  let eocdOffset = -1;
  const minOffset = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return entries;

  const cdCount = view.getUint16(eocdOffset + 10, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);

  for (let idx = 0; idx < cdCount; idx++) {
    if (cdOffset + 46 > bytes.length) break;
    if (view.getUint32(cdOffset, true) !== 0x02014b50) break;

    const method = view.getUint16(cdOffset + 10, true);
    const compSize = view.getUint32(cdOffset + 20, true);
    const nameLen = view.getUint16(cdOffset + 28, true);
    const extraLen = view.getUint16(cdOffset + 30, true);
    const commentLen = view.getUint16(cdOffset + 32, true);
    const localHeaderOffset = view.getUint32(cdOffset + 42, true);

    const name = decoder.decode(bytes.subarray(cdOffset + 46, cdOffset + 46 + nameLen));
    cdOffset += 46 + nameLen + extraLen + commentLen;

    if (!/\.(html?|mht|xml|txt)$/i.test(name)) continue;
    if (localHeaderOffset + 30 > bytes.length) continue;

    const lhNameLen = view.getUint16(localHeaderOffset + 26, true);
    const lhExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const slice = bytes.subarray(dataStart, dataStart + compSize);

    try {
      if (method === 0) {
        entries[name] = decoder.decode(slice);
      } else if (method === 8) {
        const out = await inflateRawBytes(slice);
        entries[name] = decoder.decode(out);
      }
    } catch {
      // Ignore unreadable entry
    }
  }
  return entries;
}

async function extractDocxFallbackHtml(
  arrayBuffer: ArrayBuffer,
  mammothMessages: Array<{ message: string }>
): Promise<string> {
  const bytes = new Uint8Array(arrayBuffer);

  if (bytes.length >= 2 && !(bytes[0] === 0x50 && bytes[1] === 0x4b)) {
    const rawText = new TextDecoder('utf-8').decode(bytes);
    if (/<[a-z][\s\S]*>/i.test(rawText)) {
      return extractBodyFromHtmlOrMht(rawText);
    }
    return rawText
      .split(/\r?\n\r?\n/)
      .map((p) => `<p>${p}</p>`)
      .join('');
  }

  try {
    const entries = await extractZipTextEntries(arrayBuffer);
    const htmlKey = Object.keys(entries).find((k) =>
      /(afchunk|altchunk|\.(html?|mht)$)/i.test(k)
    );
    if (htmlKey && entries[htmlKey]) {
      const extracted = extractBodyFromHtmlOrMht(entries[htmlKey]);
      if (extracted.trim()) return extracted;
    }

    const docXml = entries['word/document.xml'];
    if (docXml) {
      const parser = new DOMParser();
      const xml = parser.parseFromString(docXml, 'application/xml');
      const paras = Array.from(xml.getElementsByTagName('w:p'))
        .map((p) =>
          Array.from(p.getElementsByTagName('w:t'))
            .map((t) => t.textContent || '')
            .join('')
            .trim()
        )
        .filter(Boolean);
      if (paras.length > 0) {
        return paras.map((p) => `<p>${p}</p>`).join('');
      }
    }
  } catch {
    // Fall through
  }

  const warn = mammothMessages.map((m) => m.message).join('; ');
  return `<p>Could not extract text from .docx (${arrayBuffer.byteLength} bytes). ${warn}</p>`;
}

interface TreeEntry {
  path: string;
  type: 'blob' | 'tree';
  sha: string;
  size?: number;
}

export async function syncGitHubRepository(
  repo: RepoConfig,
  options?: {
    forceFull?: boolean;
    onProgress?: (info: SyncProgressInfo) => void;
  }
): Promise<SyncResult> {
  const forceFull = Boolean(options?.forceFull);
  const onProgress = options?.onProgress;

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github.v3+json',
  };
  if (repo.token?.trim()) {
    headers['Authorization'] = `Bearer ${repo.token.trim()}`;
  }

  onProgress?.({ phase: 'checking', completed: 0, total: 1 });

  let branch = repo.branch || 'main';
  let latestCommitSha = '';

  try {
    const commitRes = await fetch(
      `https://api.github.com/repos/${repo.owner}/${repo.repo}/commits/${encodeURIComponent(branch)}`,
      { headers }
    );
    if (commitRes.ok) {
      const commitData = (await commitRes.json()) as { sha?: string };
      latestCommitSha = commitData.sha || '';
    } else if (commitRes.status === 404 && !repo.branch) {
      branch = 'master';
    }
  } catch {
    // Proceed with tree fetch
  }

  const existingDocs = await getDocumentsByRepo(repo.id);
  const existingByPath = new Map(existingDocs.map((d) => [d.path, d]));

  if (
    !forceFull &&
    latestCommitSha &&
    latestCommitSha === repo.lastCommitSha &&
    existingDocs.length > 0 &&
    existingDocs.every((d) => (d.contentText && d.contentText.trim()) || d.blobData)
  ) {
    const upToDateRepo: RepoConfig = {
      ...repo,
      branch,
      lastSyncedAt: Date.now(),
    };
    await saveRepo(upToDateRepo);
    await addSyncLog({
      id: `log-${Date.now()}`,
      repoId: repo.id,
      timestamp: Date.now(),
      status: 'up-to-date',
      message: 'Already up to date.',
      filesUpdated: 0,
      commitSha: latestCommitSha,
    });
    return {
      repo: upToDateRepo,
      totalFiles: existingDocs.length,
      filesUpdated: 0,
      upToDate: true,
    };
  }

  const treeRef = latestCommitSha || branch;
  const treeRes = await fetch(
    `https://api.github.com/repos/${repo.owner}/${repo.repo}/git/trees/${encodeURIComponent(treeRef)}?recursive=1`,
    { headers }
  );

  if (!treeRes.ok) {
    const errMsg = `GitHub API error (${treeRes.status}): Could not read ${repo.owner}/${repo.repo}`;
    await addSyncLog({
      id: `log-err-${Date.now()}`,
      repoId: repo.id,
      timestamp: Date.now(),
      status: 'error',
      message: errMsg,
      filesUpdated: 0,
    });
    throw new Error(errMsg);
  }

  const treeData = (await treeRes.json()) as { tree?: TreeEntry[] };
  const prefix = repo.docsPath ? repo.docsPath.replace(/^\/+|\/+$/g, '') + '/' : '';
  const targetBlobs = (treeData.tree || []).filter((item) => {
    if (item.type !== 'blob') return false;
    if (prefix && !item.path.startsWith(prefix)) return false;
    const ext = item.path.toLowerCase().match(/\.[^.]+$/)?.[0] || '';
    return ALLOWED_EXTS.includes(ext);
  });

  const activeKeys = new Set<string>();
  const updatedDocs: StudyDocument[] = [];
  let filesUpdated = 0;

  for (let i = 0; i < targetBlobs.length; i++) {
    const item = targetBlobs[i];
    const key = `${repo.id}:${item.path}`;
    activeKeys.add(key);

    const existing = existingByPath.get(item.path);
    const hasValidContent = Boolean(
      existing && ((existing.contentText && existing.contentText.trim()) || existing.blobData)
    );
    if (!forceFull && existing && existing.sha === item.sha && hasValidContent) {
      continue;
    }

    const fileName = item.path.split('/').pop() || item.path;
    onProgress?.({
      phase: 'downloading',
      completed: i + 1,
      total: targetBlobs.length,
      currentFile: fileName,
    });

    const encodedPath = item.path.split('/').map(encodeURIComponent).join('/');
    const rawUrl = `https://raw.githubusercontent.com/${repo.owner}/${repo.repo}/${encodeURIComponent(branch)}/${encodedPath}`;
    const rawHeaders: Record<string, string> = {};
    if (repo.token?.trim()) {
      rawHeaders['Authorization'] = `Bearer ${repo.token.trim()}`;
    }

    const res = await fetch(rawUrl, { headers: rawHeaders });
    if (!res.ok) continue;

    onProgress?.({
      phase: 'parsing',
      completed: i + 1,
      total: targetBlobs.length,
      currentFile: fileName,
    });

    const ext = fileName.toLowerCase().match(/\.[^.]+$/)?.[0] || '';
    const { subject, subjectSlug } = inferSubject(repo.repo, item.path);

    let type: StudyDocument['type'] = 'text';
    let contentText: string | undefined;
    let blobData: Blob | undefined;
    let size = item.size || 0;

    if (ext === '.pdf') {
      type = 'pdf';
      blobData = await res.blob();
      size = blobData.size || size;
    } else if (ext === '.docx') {
      type = 'docx';
      const ab = await res.arrayBuffer();
      size = ab.byteLength || size;
      const result = await mammoth.convertToHtml({ arrayBuffer: ab });
      const htmlVal = (result.value || '').trim();
      const plain = htmlVal.replace(/<[^>]+>/g, '').trim();
      contentText = plain
        ? htmlVal
        : await extractDocxFallbackHtml(ab, result.messages || []);
    } else {
      type = ext === '.html' || ext === '.htm' ? 'html' : ext === '.md' || ext === '.markdown' ? 'markdown' : 'text';
      contentText = await res.text();
      size = contentText.length || size;
    }

    updatedDocs.push({
      key,
      repoId: repo.id,
      path: item.path,
      subject,
      subjectSlug,
      title: formatTitle(fileName),
      fileName,
      type,
      contentText,
      blobData,
      sha: item.sha,
      size,
      readTimeMinutes: estimateReadTime(contentText || ''),
      orderIndex: extractOrderIndex(fileName, i),
      updatedAt: Date.now(),
    });
    filesUpdated++;
  }

  onProgress?.({ phase: 'saving', completed: targetBlobs.length, total: targetBlobs.length });

  await saveDocuments(updatedDocs);
  await deleteRemovedDocuments(repo.id, activeKeys);

  const finalDocs = await getDocumentsByRepo(repo.id);
  const totalBytes = finalDocs.reduce((sum, d) => sum + (d.size || 0), 0);

  const updatedRepo: RepoConfig = {
    ...repo,
    branch,
    lastCommitSha: latestCommitSha || repo.lastCommitSha,
    lastSyncedAt: Date.now(),
    totalFiles: finalDocs.length,
    totalBytes,
  };

  await saveRepo(updatedRepo);
  await addSyncLog({
    id: `log-${Date.now()}`,
    repoId: repo.id,
    timestamp: Date.now(),
    status: 'success',
    message: `Synced ${filesUpdated} updated module(s) from ${repo.owner}/${repo.repo}.`,
    filesUpdated,
    commitSha: latestCommitSha || undefined,
  });

  return {
    repo: updatedRepo,
    totalFiles: finalDocs.length,
    filesUpdated,
    upToDate: false,
  };
}

export async function registerPeriodicBackgroundSync(intervalMinutes: number): Promise<boolean> {
  if (!intervalMinutes || intervalMinutes <= 0) return false;
  try {
    if (!('serviceWorker' in navigator)) return false;
    const reg = await navigator.serviceWorker.ready;
    const periodicSync = (
      reg as unknown as {
        periodicSync?: {
          register: (tag: string, options: { minInterval: number }) => Promise<void>;
        };
      }
    ).periodicSync;

    if (periodicSync) {
      await periodicSync.register('scholar12-github-sync', {
        minInterval: Math.max(15, intervalMinutes) * 60 * 1000,
      });
      return true;
    }
  } catch {
    // Periodic background sync unsupported in WebView
  }
  return false;
}
