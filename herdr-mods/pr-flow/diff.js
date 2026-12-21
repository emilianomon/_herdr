import { diffRows } from './diff-view.js'; // _herdr: the Git diff dialog's rows (copied by bin/tab-namer-install.sh)

// Parses `gh pr diff` output into files and numbered lines.
export function parseDiff(text) {
  const files = [];
  let file = null;
  for (const line of String(text ?? '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      file = { path: m ? m[2] : line.slice(11), status: 'M', add: 0, del: 0, binary: false, body: [] };
      files.push(file);
      continue;
    }
    if (!file) continue;
    if (!file.body.length && !line.startsWith('@@')) {
      if (line.startsWith('rename to ')) { file.path = line.slice(10); file.status = 'R'; }
      else if (line.startsWith('new file mode')) file.status = 'A';
      else if (line.startsWith('deleted file mode')) file.status = 'D';
      else if (line.startsWith('Binary files')) file.binary = true;
      continue;
    }
    file.body.push(line);
    if (line.startsWith('+')) file.add += 1;
    else if (line.startsWith('-')) file.del += 1;
  }
  return files.map(({ body, ...f }) => {
    const rows = diffRows(body.join('\n')) ?? [{ kind: '', text: f.binary ? 'Binary file not shown.' : 'No text changes' }];
    return { ...f, rows };
  });
}
