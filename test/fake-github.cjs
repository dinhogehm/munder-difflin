'use strict';

// A fake GitHub (REST API + raw host) on 127.0.0.1 for the skill importer tests.
// The real network is never touched.

const http = require('node:http');
const crypto = require('node:crypto');

const sha1 = (b) => crypto.createHash('sha1').update(b).digest('hex');
const blobSha = (buf) => sha1(Buffer.concat([Buffer.from(`blob ${buf.length}\0`), buf]));

class FakeGithub {
  constructor() {
    this.repos = new Map(); // 'owner/repo' (lower) -> { full, defaultBranch, isPrivate, refs, commits }
    this.requests = []; // { url, headers }
    this.override = null; // (req) => { status, headers?, body? } | undefined
    this.rawTamper = new Map(); // `${sha}/${path}` -> Buffer
    this.counter = 0;
    this.chunkedRaw = false;
    this.redirects = new Map(); // api path -> location
  }

  addRepo(full, { defaultBranch = 'main', isPrivate = false } = {}) {
    this.repos.set(full.toLowerCase(), { full, defaultBranch, isPrivate, refs: {}, commits: {} });
  }

  /** files: { path: string | Buffer | { content, mode } | { symlink } | { submodule } } */
  commit(full, branch, files) {
    const repo = this.repos.get(full.toLowerCase());
    const blobs = new Map();
    const entries = [];
    for (const [p, v] of Object.entries(files)) {
      if (v && typeof v === 'object' && !Buffer.isBuffer(v) && v.submodule) {
        entries.push({ path: p, mode: '160000', type: 'commit', sha: sha1(`sub${p}`) });
        continue;
      }
      let content;
      let mode = '100644';
      if (v && typeof v === 'object' && !Buffer.isBuffer(v)) {
        if (v.symlink !== undefined) { content = Buffer.from(v.symlink); mode = '120000'; }
        else { content = Buffer.isBuffer(v.content) ? v.content : Buffer.from(v.content); mode = v.mode || '100644'; }
      } else content = Buffer.isBuffer(v) ? v : Buffer.from(v);
      const sha = blobSha(content);
      blobs.set(p, content);
      entries.push({ path: p, mode, type: 'blob', sha, size: content.length });
    }
    // tree entries for every directory (sha = hash of the sorted children)
    const dirs = new Set();
    for (const e of entries) {
      const parts = e.path.split('/');
      for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
    }
    const treeSha = (dir) => {
      const prefix = dir ? `${dir}/` : '';
      const lines = entries.filter((e) => e.path.startsWith(prefix)).map((e) => `${e.path}:${e.mode}:${e.sha}`).sort();
      return sha1(`tree:${dir}\n${lines.join('\n')}`);
    };
    for (const d of dirs) entries.push({ path: d, mode: '040000', type: 'tree', sha: treeSha(d) });
    const commitSha = sha1(`commit${++this.counter}${full}${Date.now()}${Math.random()}`);
    repo.commits[commitSha] = { entries, blobs, rootSha: treeSha('') };
    repo.refs[branch] = commitSha;
    return commitSha;
  }

  tamper(commitSha, path, content) { this.rawTamper.set(`${commitSha}/${path}`, Buffer.from(content)); }

  async listen() {
    this.server = http.createServer((req, res) => this.handle(req, res));
    await new Promise((r) => this.server.listen(0, '127.0.0.1', r));
    const { port } = this.server.address();
    this.origin = `http://127.0.0.1:${port}`;
    return { apiBase: `${this.origin}/api`, rawBase: `${this.origin}/raw`, origin: this.origin };
  }

  close() { return new Promise((r) => this.server.close(r)); }

  handle(req, res) {
    this.requests.push({ url: req.url, headers: req.headers });
    const send = (status, body, headers = {}) => {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
      res.writeHead(status, { 'content-length': buf.length, ...headers });
      res.end(buf);
    };
    if (this.override) {
      const o = this.override({ url: req.url, headers: req.headers });
      if (o) return send(o.status, o.body ?? '', o.headers || {});
    }
    const u = new URL(req.url, 'http://x');
    const path = decodeURIComponent(u.pathname);
    const redirect = this.redirects.get(path);
    if (redirect) return send(302, '', { location: redirect });
    let m;
    if ((m = /^\/api\/repos\/([^/]+)\/([^/]+)$/.exec(path))) {
      const repo = this.repos.get(`${m[1]}/${m[2]}`.toLowerCase());
      if (!repo) return send(404, { message: 'Not Found' });
      return send(200, { full_name: repo.full, default_branch: repo.defaultBranch, private: repo.isPrivate });
    }
    if ((m = /^\/api\/repos\/([^/]+)\/([^/]+)\/commits\/(.+)$/.exec(path))) {
      const repo = this.repos.get(`${m[1]}/${m[2]}`.toLowerCase());
      if (!repo) return send(404, { message: 'Not Found' });
      const sha = repo.refs[m[3]] || (repo.commits[m[3]] ? m[3] : null);
      if (!sha) return send(422, { message: 'No commit found' });
      return send(200, sha, { 'content-type': 'text/plain' });
    }
    if ((m = /^\/api\/repos\/([^/]+)\/([^/]+)\/git\/trees\/([0-9a-f]{40})$/.exec(path))) {
      const repo = this.repos.get(`${m[1]}/${m[2]}`.toLowerCase());
      let c = repo && repo.commits[m[3]];
      let dir = '';
      if (repo && !c) {
        // a tree sha: find the commit that has a folder with it
        for (const cc of Object.values(repo.commits)) {
          if (cc.rootSha === m[3]) { c = cc; break; }
          const hit = cc.entries.find((e) => e.type === 'tree' && e.sha === m[3]);
          if (hit) { c = cc; dir = hit.path; break; }
        }
      }
      if (!c) return send(404, { message: 'Not Found' });
      this.treeRequests = (this.treeRequests || 0) + 1;
      if (u.searchParams.get('recursive') === '1') return send(200, { sha: c.rootSha, tree: c.entries, truncated: !!repo.truncated });
      const prefix = dir ? `${dir}/` : '';
      const kids = c.entries
        .filter((e) => e.path.startsWith(prefix) && !e.path.slice(prefix.length).includes('/'))
        .map((e) => ({ ...e, path: e.path.slice(prefix.length) }));
      return send(200, { sha: dir ? m[3] : c.rootSha, tree: kids, truncated: false });
    }
    if ((m = /^\/raw\/([^/]+)\/([^/]+)\/([0-9a-f]{40})\/(.+)$/.exec(path))) {
      const repo = this.repos.get(`${m[1]}/${m[2]}`.toLowerCase());
      const c = repo && repo.commits[m[3]];
      const tampered = this.rawTamper.get(`${m[3]}/${m[4]}`);
      if (tampered && this.chunkedRaw) {
        // No content-length: the importer must cap the body while streaming it.
        res.writeHead(200, { "transfer-encoding": "chunked" });
        res.write(tampered.subarray(0, 100));
        res.end(tampered.subarray(100));
        return;
      }
      if (tampered) return send(200, tampered);
      if (!c || !c.blobs.has(m[4])) return send(404, 'Not Found');
      return send(200, c.blobs.get(m[4]));
    }
    return send(404, 'nope');
  }
}

module.exports = { FakeGithub, blobSha };
