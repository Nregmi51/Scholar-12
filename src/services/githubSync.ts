import mammoth from 'mammoth';
import { GitHubRepoConfig, StudyDocument, Subject } from '../types/study';

export interface ParsedGitHubInput {
  owner: string;
  repo: string;
  branch: string;
  path: string;
}

const ALLOWED_EXTS = ['.md', '.markdown', '.txt', '.html', '.htm', '.docx'];

function inferSubjectFromPath(path: string): Subject {
  const lower = path.toLowerCase();
  if (lower.includes('soc') || lower.includes('social')) return 'Social Studies';
  if (lower.includes('nep')) return 'Nepali';
  if (lower.includes('eng')) return 'English';
  if (lower.includes('math')) return 'Mathematics';
  if (lower.includes('phy')) return 'Physics';
  if (lower.includes('chem')) return 'Chemistry';
  if (lower.includes('bio')) return 'Biology';
  if (lower.includes('comp') || lower.includes('cs')) return 'Computer Science';
  if (lower.includes('econ')) return 'Economics';
  if (lower.includes('acc')) return 'Accountancy';
  return 'General Notes';
}

export function parseGitHubInput(input: string): ParsedGitHubInput | null {
  if (typeof input !== 'string') return null;
  const cleaned = input.trim().replace(/\/+$/, '');
  if (!cleaned) return null;

  const shortMatch = cleaned.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/(.*))?$/);
  if (shortMatch && !cleaned.includes('github.com')) {
    return {
      owner: shortMatch[1],
      repo: shortMatch[2],
      branch: 'main',
      path: shortMatch[3] || '',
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
    let path = '';

    if (parts.length >= 4 && (parts[2] === 'tree' || parts[2] === 'blob')) {
      branch = parts[3] || 'main';
      path = parts.slice(4).join('/');
    } else if (parts.length > 2) {
      path = parts.slice(2).join('/');
    }

    return { owner, repo, branch, path };
  } catch {
    return null;
  }
}

function estimateReadTime(text: string): number {
  const plain = text.replace(/<[^>]+>/g, ' ').trim();
  const words = plain ? plain.split(/\s+/).length : 0;
  return Math.max(1, Math.round(words / 180));
}

function formatDocTitle(fileName: string): string {
  return fileName
    .replace(/\.[^.]+$/, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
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
    // Fall through to diagnostic message
  }

  const warn = mammothMessages.map((m) => m.message).join('; ');
  return `<p>Could not extract text from .docx (${arrayBuffer.byteLength} bytes). ${warn}</p>`;
}

interface GitHubContentItem {
  name: string;
  path: string;
  type: 'file' | 'dir';
  download_url: string | null;
}

async function collectFilesFromContents(
  owner: string,
  repo: string,
  subPath: string,
  branch: string | undefined,
  headers: Record<string, string>
): Promise<GitHubContentItem[]> {
  const refQuery = branch ? `?ref=${encodeURIComponent(branch)}` : '';
  const apiUrl = `https://api.github.com/repos/${owner}/${repo}/contents/${subPath}${refQuery}`;
  const res = await fetch(apiUrl, { headers });
  if (!res.ok) {
    throw new Error(`GitHub API error (${res.status}): Could not fetch ${owner}/${repo}`);
  }

  const payload = await res.json();
  const items: GitHubContentItem[] = Array.isArray(payload) ? payload : [payload];
  const files: GitHubContentItem[] = [];

  for (const item of items) {
    if (item.type === 'dir') {
      const nested = await collectFilesFromContents(owner, repo, item.path, branch, headers);
      files.push(...nested);
    } else if (item.type === 'file' && item.download_url) {
      const extMatch = item.name.toLowerCase().match(/\.[^.]+$/);
      if (extMatch && ALLOWED_EXTS.includes(extMatch[0])) {
        files.push(item);
      }
    }
  }
  return files;
}

export async function syncGitHubRepository(
  repoOrInput: GitHubRepoConfig | string,
  token?: string,
  onProgress?: (status: string) => void
): Promise<StudyDocument[]> {
  let owner = '';
  let repo = '';
  let branch: string | undefined;
  let path = '';

  if (typeof repoOrInput === 'string') {
    const parsed = parseGitHubInput(repoOrInput);
    if (!parsed) {
      throw new Error('Invalid GitHub repository URL. Example: https://github.com/Nregmi51/Soc-Docx-12');
    }
    owner = parsed.owner;
    repo = parsed.repo;
    branch = parsed.branch;
    path = parsed.path;
  } else if (repoOrInput && typeof repoOrInput === 'object') {
    owner = repoOrInput.owner;
    repo = repoOrInput.repo;
    branch = repoOrInput.branch;
    path = repoOrInput.path || '';
  }

  if (!owner || !repo) {
    throw new Error('Repository owner and name are required.');
  }

  const safeToken = typeof token === 'string' ? token.trim() : '';
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github.v3+json',
  };
  if (safeToken) {
    headers['Authorization'] = `Bearer ${safeToken}`;
  }

  onProgress?.(`Connecting to ${owner}/${repo}...`);

  if (!branch) {
    try {
      const repoRes = await fetch(`https://api.github.com/repos/${owner}/${repo}`, { headers });
      if (repoRes.ok) {
        const repoMeta = (await repoRes.json()) as { default_branch?: string };
        branch = repoMeta.default_branch || 'main';
      }
    } catch {
      branch = 'main';
    }
  }

  const files = await collectFilesFromContents(owner, repo, path, branch, headers);
  const docs: StudyDocument[] = [];

  const rawHeaders: Record<string, string> = {};
  if (safeToken) {
    rawHeaders['Authorization'] = `Bearer ${safeToken}`;
  }

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (!file.download_url) continue;

    onProgress?.(`Downloading ${file.name} (${i + 1}/${files.length})...`);
    const rawRes = await fetch(file.download_url, { headers: rawHeaders });
    if (!rawRes.ok) continue;

    const ext = file.name.toLowerCase().match(/\.[^.]+$/)?.[0] || '';
    let docContent = '';
    let format: StudyDocument['format'] = 'text';

    if (ext === '.docx') {
      const arrayBuffer = await rawRes.arrayBuffer();
      const result = await mammoth.convertToHtml({ arrayBuffer });
      const htmlVal = (result.value || '').trim();
      const plainCheck = htmlVal.replace(/<[^>]+>/g, '').trim();

      docContent = plainCheck
        ? htmlVal
        : await extractDocxFallbackHtml(arrayBuffer, result.messages || []);
      format = 'docx';
    } else {
      docContent = await rawRes.text();
      if (ext === '.html' || ext === '.htm') format = 'html';
      else if (ext === '.md' || ext === '.markdown') format = 'markdown';
      else format = 'text';
    }

    const subject = inferSubjectFromPath(`${repo}/${file.path}`);

    docs.push({
      id: `gh-${owner}-${repo}-${file.path}`.replace(/[^a-zA-Z0-9_-]/g, '_'),
      title: formatDocTitle(file.name),
      subject,
      format,
      content: docContent,
      source: 'github',
      repoPath: `${owner}/${repo}/${file.path}`,
      updatedAt: new Date().toISOString(),
      readTimeMinutes: estimateReadTime(docContent),
      progress: 0,
      isBookmarked: false,
    });
  }

  return docs;
}

export async function registerPeriodicBackgroundSync(
  _onSync?: () => Promise<void> | void
): Promise<boolean> {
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
        minInterval: 12 * 60 * 60 * 1000,
      });
      return true;
    }
  } catch {
    // Periodic background sync not supported
  }
  return false;
}
