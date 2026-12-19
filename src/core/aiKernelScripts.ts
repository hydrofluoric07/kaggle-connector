import { AiToolError } from './aiPolicy';

export const AI_KERNEL_JSON_MARKER = '__KC_AI_JSON__:';

/**
 * Safely encode an arbitrary JSON-serializable payload as a Python expression
 * using Base64-encoded UTF-8 JSON so special quotes/newlines/escapes can never
 * break out of the Python source or cause code injection.
 */
export function encodePythonJsonPayload(payload: unknown): string {
  const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  return `json.loads(base64.b64decode("${b64}").decode("utf-8"))`;
}

/**
 * Parse a JSON payload emitted by an extension-authored Python script on a
 * dedicated marker line (`__KC_AI_JSON__:{...}`).
 */
export function parseMarkedJsonOutput<T>(
  stdout: string,
  marker = AI_KERNEL_JSON_MARKER
): T {
  const lines = (stdout ?? '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    const idx = line.indexOf(marker);
    if (idx >= 0) {
      const rawJson = line.slice(idx + marker.length).trim();
      try {
        return JSON.parse(rawJson) as T;
      } catch (error) {
        throw new AiToolError('INTERNAL_ERROR', 'Failed to parse JSON result from remote kernel.', {
          cause: error
        });
      }
    }
  }
  throw new AiToolError('INTERNAL_ERROR', 'Remote kernel script did not return structured output.', {
    details: { stdoutTail: (stdout ?? '').slice(-400) }
  });
}

export interface ListInputScriptParams {
  targetAbsPath: string;
  recursive: boolean;
  maxDepth: number;
  maxEntries: number;
}

export function buildListInputScript(params: ListInputScriptParams): string {
  const payloadExpr = encodePythonJsonPayload(params);
  return [
    'import base64, json, os',
    `__kc_p = ${payloadExpr}`,
    'def __kc_run(p):',
    '    root = os.path.realpath("/kaggle/input")',
    '    if not os.path.exists(root):',
    '        return {"ok": True, "root": "/kaggle/input", "path": "", "exists": False, "entries": [], "truncated": False}',
    '    target = os.path.realpath(p["targetAbsPath"])',
    '    if target != root and not target.startswith(root + os.sep):',
    '        return {"ok": False, "code": "OUT_OF_SCOPE", "message": "Path is outside read-only /kaggle/input"}',
    '    if not os.path.exists(target):',
    '        return {"ok": False, "code": "NOT_FOUND", "message": f"Dataset path not found: {p[\'targetAbsPath\']}"}',
    '    if not os.path.isdir(target):',
    '        st = os.stat(target)',
    '        rel = os.path.relpath(target, root).replace(os.sep, "/")',
    '        return {"ok": True, "root": "/kaggle/input", "path": rel, "exists": True, "isFile": True, "entries": [{"name": os.path.basename(target), "path": rel, "absolutePath": "/kaggle/input/" + rel, "type": "file", "size": st.st_size, "lastModified": int(st.st_mtime * 1000)}], "truncated": False}',
    '    entries = []',
    '    truncated = False',
    '    max_entries = int(p["maxEntries"])',
    '    max_depth = int(p["maxDepth"])',
    '    recursive = bool(p["recursive"])',
    '    def walk_dir(cur, depth):',
    '        nonlocal truncated',
    '        try:',
    '            names = sorted(os.listdir(cur))',
    '        except OSError:',
    '            return',
    '        for name in names:',
    '            if len(entries) >= max_entries:',
    '                truncated = True',
    '                return',
    '            full = os.path.join(cur, name)',
    '            real_full = os.path.realpath(full)',
    '            if real_full != root and not real_full.startswith(root + os.sep):',
    '                continue',
    '            try:',
    '                st = os.stat(full)',
    '            except OSError:',
    '                continue',
    '            is_dir = os.path.isdir(full)',
    '            rel = os.path.relpath(full, root).replace(os.sep, "/")',
    '            entries.append({',
    '                "name": name,',
    '                "path": rel,',
    '                "absolutePath": "/kaggle/input/" + rel,',
    '                "type": "directory" if is_dir else "file",',
    '                "size": None if is_dir else st.st_size,',
    '                "lastModified": int(st.st_mtime * 1000),',
    '            })',
    '            if is_dir and recursive and depth < max_depth:',
    '                walk_dir(full, depth + 1)',
    '                if truncated:',
    '                    return',
    '    walk_dir(target, 1)',
    '    rel_target = "" if target == root else os.path.relpath(target, root).replace(os.sep, "/")',
    '    return {"ok": True, "root": "/kaggle/input", "path": rel_target, "exists": True, "entries": entries, "truncated": truncated}',
    `print("${AI_KERNEL_JSON_MARKER}" + json.dumps(__kc_run(__kc_p), ensure_ascii=False))`
  ].join('\n');
}

export interface InspectDataScriptParams {
  allowedRootAbsPath: string;
  targetAbsPath: string;
  sampleRows: number;
  delimiter?: string;
  returnImage: boolean;
}

export function buildInspectDataScript(params: InspectDataScriptParams): string {
  const payloadExpr = encodePythonJsonPayload(params);
  return [
    'import base64, csv, io, json, os',
    `__kc_p = ${payloadExpr}`,
    'def __kc_safe_val(v):',
    '    if v is None or isinstance(v, (bool, int, float, str)):',
    '        if isinstance(v, float) and (v != v):',
    '            return None',
    '        if isinstance(v, str) and len(v) > 300:',
    '            return v[:300] + "...[truncated]"',
    '        return v',
    '    s = str(v)',
    '    return s[:300] + "...[truncated]" if len(s) > 300 else s',
    'def __kc_run(p):',
    '    root = os.path.realpath(p["allowedRootAbsPath"])',
    '    target = os.path.realpath(p["targetAbsPath"])',
    '    if target != root and not target.startswith(root + os.sep):',
    '        return {"ok": False, "code": "OUT_OF_SCOPE", "message": "Target path is outside the allowed scope"}',
    '    if not os.path.exists(target):',
    '        return {"ok": False, "code": "NOT_FOUND", "message": f"Path not found: {p[\'targetAbsPath\']}"}',
    '    sample_rows = max(1, min(20, int(p.get("sampleRows", 5))))',
    '    if os.path.isdir(target):',
    '        ext_counts = {}',
    '        total_files = 0',
    '        total_dirs = 0',
    '        total_bytes = 0',
    '        samples = []',
    '        truncated = False',
    '        for dp, dns, fns in os.walk(target):',
    '            total_dirs += len(dns)',
    '            for fn in fns:',
    '                total_files += 1',
    '                fp = os.path.join(dp, fn)',
    '                try:',
    '                    sz = os.path.getsize(fp)',
    '                except OSError:',
    '                    sz = 0',
    '                total_bytes += sz',
    '                ext = os.path.splitext(fn)[1].lower() or "<no-ext>"',
    '                ext_counts[ext] = ext_counts.get(ext, 0) + 1',
    '                if len(samples) < 25:',
    '                    samples.append({"path": os.path.relpath(fp, target).replace(os.sep, "/"), "size": sz})',
    '                if total_files >= 50000:',
    '                    truncated = True',
    '                    break',
    '            if truncated:',
    '                break',
    '        return {"ok": True, "kind": "directory", "absolutePath": target, "totalFiles": total_files, "totalDirs": total_dirs, "totalBytes": total_bytes, "extensionCounts": ext_counts, "sampleFiles": samples, "truncated": truncated}',
    '    size = os.path.getsize(target)',
    '    ext = os.path.splitext(target)[1].lower()',
    '    if ext in (".csv", ".tsv"):',
    '        delim = p.get("delimiter") or ("\\t" if ext == ".tsv" else ",")',
    '        rows = []',
    '        headers = []',
    '        row_count = 0',
    '        row_count_estimated = False',
    '        null_counts = {}',
    '        with open(target, "r", encoding="utf-8", errors="replace", newline="") as fh:',
    '            reader = csv.reader(fh, delimiter=delim)',
    '            headers = next(reader, [])',
    '            for h in headers:',
    '                null_counts[h] = 0',
    '            for row in reader:',
    '                row_count += 1',
    '                if len(rows) < sample_rows:',
    '                    obj = {}',
    '                    for idx, h in enumerate(headers):',
    '                        val = row[idx] if idx < len(row) else ""',
    '                        obj[h] = __kc_safe_val(val)',
    '                    rows.append(obj)',
    '                if row_count <= 20000:',
    '                    for idx, h in enumerate(headers):',
    '                        val = row[idx] if idx < len(row) else ""',
    '                        if val == "" or val.lower() in ("nan", "null", "none", "na"):',
    '                            null_counts[h] = null_counts.get(h, 0) + 1',
    '                elif size > 50 * 1024 * 1024 and row_count == 20001:',
    '                    pos = fh.tell()',
    '                    if pos > 0:',
    '                        row_count = int(round((size / pos) * 20000))',
    '                        row_count_estimated = True',
    '                    break',
    '        return {"ok": True, "kind": "tabular", "format": ext.lstrip("."), "absolutePath": target, "sizeBytes": size, "columnCount": len(headers), "columns": headers, "rowCount": row_count, "rowCountEstimated": row_count_estimated, "nullCountsSampled": null_counts, "sampleRows": rows}',
    '    if ext in (".parquet", ".pq", ".feather"):',
    '        try:',
    '            if ext == ".feather":',
    '                import pyarrow.feather as pf',
    '                tbl = pf.read_table(target)',
    '                cols = [{"name": f.name, "dtype": str(f.type)} for f in tbl.schema]',
    '                head = tbl.slice(0, sample_rows).to_pylist()',
    '                return {"ok": True, "kind": "tabular", "format": "feather", "absolutePath": target, "sizeBytes": size, "columnCount": len(cols), "columns": cols, "rowCount": tbl.num_rows, "sampleRows": [{k: __kc_safe_val(v) for k, v in r.items()} for r in head]}',
    '            import pyarrow.parquet as pq',
    '            pf_obj = pq.ParquetFile(target)',
    '            schema = pf_obj.schema_arrow',
    '            cols = [{"name": f.name, "dtype": str(f.type)} for f in schema]',
    '            num_rows = pf_obj.metadata.num_rows if pf_obj.metadata else None',
    '            num_rg = pf_obj.num_row_groups',
    '            head_rows = []',
    '            if num_rg > 0:',
    '                rg = pf_obj.read_row_group(0)',
    '                head_rows = [{k: __kc_safe_val(v) for k, v in r.items()} for r in rg.slice(0, sample_rows).to_pylist()]',
    '            return {"ok": True, "kind": "tabular", "format": "parquet", "absolutePath": target, "sizeBytes": size, "columnCount": len(cols), "columns": cols, "rowCount": num_rows, "rowGroups": num_rg, "sampleRows": head_rows}',
    '        except Exception as e:',
    '            try:',
    '                import pandas as pd',
    '                df = pd.read_feather(target) if ext == ".feather" else pd.read_parquet(target)',
    '                cols = [{"name": str(c), "dtype": str(dt)} for c, dt in df.dtypes.items()]',
    '                head = [{str(k): __kc_safe_val(v) for k, v in r.items()} for r in df.head(sample_rows).to_dict(orient="records")]',
    '                return {"ok": True, "kind": "tabular", "format": ext.lstrip("."), "absolutePath": target, "sizeBytes": size, "columnCount": len(cols), "columns": cols, "rowCount": int(len(df)), "sampleRows": head}',
    '            except Exception as e2:',
    '                return {"ok": False, "code": "INTERNAL_ERROR", "message": f"Failed to parse {ext} file: {e2 or e}"}',
    '    if ext in (".json", ".jsonl", ".ndjson"):',
    '        if ext in (".jsonl", ".ndjson"):',
    '            samples = []',
    '            line_count = 0',
    '            with open(target, "r", encoding="utf-8", errors="replace") as fh:',
    '                for line in fh:',
    '                    if not line.strip():',
    '                        continue',
    '                    line_count += 1',
    '                    if len(samples) < sample_rows:',
    '                        try:',
    '                            samples.append(json.loads(line))',
    '                        except Exception:',
    '                            samples.append(line[:300])',
    '            return {"ok": True, "kind": "jsonl", "absolutePath": target, "sizeBytes": size, "rowCount": line_count, "sampleRows": samples}',
    '        if size > 20 * 1024 * 1024:',
    '            with open(target, "r", encoding="utf-8", errors="replace") as fh:',
    '                preview = fh.read(4096)',
    '            return {"ok": True, "kind": "json", "absolutePath": target, "sizeBytes": size, "tooLargeForFullParse": True, "preview": preview}',
    '        with open(target, "r", encoding="utf-8", errors="replace") as fh:',
    '            obj = json.load(fh)',
    '        if isinstance(obj, dict):',
    '            keys = list(obj.keys())',
    '            preview = {k: __kc_safe_val(obj[k]) for k in keys[:20]}',
    '            return {"ok": True, "kind": "json", "rootType": "object", "absolutePath": target, "sizeBytes": size, "keyCount": len(keys), "keys": keys[:100], "preview": preview}',
    '        if isinstance(obj, list):',
    '            return {"ok": True, "kind": "json", "rootType": "array", "absolutePath": target, "sizeBytes": size, "length": len(obj), "sampleItems": [__kc_safe_val(x) for x in obj[:sample_rows]]}',
    '        return {"ok": True, "kind": "json", "rootType": type(obj).__name__, "absolutePath": target, "sizeBytes": size, "value": __kc_safe_val(obj)}',
    '    if ext in (".npy", ".npz"):',
    '        import numpy as np',
    '        if ext == ".npy":',
    '            arr = np.load(target, mmap_mode="r", allow_pickle=False)',
    '            return {"ok": True, "kind": "numpy", "format": "npy", "absolutePath": target, "sizeBytes": size, "shape": list(arr.shape), "dtype": str(arr.dtype)}',
    '        with np.load(target, allow_pickle=False) as z:',
    '            arrays = {k: {"shape": list(z[k].shape), "dtype": str(z[k].dtype)} for k in list(z.files)[:50]}',
    '            return {"ok": True, "kind": "numpy", "format": "npz", "absolutePath": target, "sizeBytes": size, "keyCount": len(z.files), "arrays": arrays}',
    '    if ext in (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".tif", ".tiff"):',
    '        try:',
    '            from PIL import Image',
    '            with Image.open(target) as img:',
    '                info = {"ok": True, "kind": "image", "absolutePath": target, "sizeBytes": size, "format": img.format, "mode": img.mode, "width": img.width, "height": img.height}',
    '                if p.get("returnImage"):',
    '                    copy_img = img.copy()',
    '                    copy_img.thumbnail((1024, 1024))',
    '                    buf = io.BytesIO()',
    '                    if copy_img.mode not in ("RGB", "RGBA"):',
    '                        copy_img = copy_img.convert("RGB")',
    '                    out_fmt = "PNG" if copy_img.mode == "RGBA" else "JPEG"',
    '                    copy_img.save(buf, format=out_fmt, quality=85)',
    '                    info["previewImage"] = {"mimeType": "image/png" if out_fmt == "PNG" else "image/jpeg", "data": base64.b64encode(buf.getvalue()).decode("ascii")}',
    '                return info',
    '        except Exception as e:',
    '            return {"ok": True, "kind": "image", "absolutePath": target, "sizeBytes": size, "error": str(e)}',
    '    with open(target, "rb") as fh:',
    '        head = fh.read(4096)',
    '    is_bin = b"\\x00" in head',
    '    if is_bin:',
    '        return {"ok": True, "kind": "binary", "absolutePath": target, "sizeBytes": size, "extension": ext}',
    '    text_lines = head.decode("utf-8", errors="replace").splitlines()',
    '    return {"ok": True, "kind": "text", "absolutePath": target, "sizeBytes": size, "extension": ext, "previewLines": text_lines[:sample_rows * 4]}',
    `print("${AI_KERNEL_JSON_MARKER}" + json.dumps(__kc_run(__kc_p), ensure_ascii=False))`
  ].join('\n');
}

export interface SearchFilesScriptParams {
  allowedRootAbsPath: string;
  searchRootAbsPath: string;
  workingRootAbsPath: string;
  namePattern?: string;
  query?: string;
  isRegex: boolean;
  caseSensitive: boolean;
  includeGlobs?: readonly string[];
  excludeGlobs?: readonly string[];
  maxResults: number;
  contextLines: number;
  maxFileBytes: number;
}

export function buildSearchFilesScript(params: SearchFilesScriptParams): string {
  const payloadExpr = encodePythonJsonPayload(params);
  return [
    'import base64, fnmatch, json, os, re',
    `__kc_p = ${payloadExpr}`,
    'def __kc_run(p):',
    '    allowed_root = os.path.realpath(p["allowedRootAbsPath"])',
    '    working_root = os.path.realpath(p["workingRootAbsPath"])',
    '    search_root = os.path.realpath(p["searchRootAbsPath"])',
    '    if search_root != allowed_root and not search_root.startswith(allowed_root + os.sep):',
    '        return {"ok": False, "code": "OUT_OF_SCOPE", "message": "Search directory is outside the allowed scope"}',
    '    if not os.path.exists(search_root):',
    '        return {"ok": False, "code": "NOT_FOUND", "message": f"Directory not found: {p[\'searchRootAbsPath\']}"}',
    '    name_pat = (p.get("namePattern") or "").strip()',
    '    query = p.get("query")',
    '    is_regex = bool(p.get("isRegex"))',
    '    case_sensitive = bool(p.get("caseSensitive"))',
    '    include_globs = p.get("includeGlobs") or []',
    '    exclude_globs = p.get("excludeGlobs") or []',
    '    max_results = max(1, min(200, int(p.get("maxResults", 50))))',
    '    context_lines = max(0, min(3, int(p.get("contextLines", 0))))',
    '    max_file_bytes = max(1024, int(p.get("maxFileBytes", 2 * 1024 * 1024)))',
    '    skip_dirs = {".git", ".ipynb_checkpoints", ".virtual_documents", "__pycache__", "node_modules", ".venv", "venv"}',
    '    regex = None',
    '    if query:',
    '        flags = 0 if case_sensitive else re.IGNORECASE',
    '        try:',
    '            regex = re.compile(query if is_regex else re.escape(query), flags)',
    '        except re.error as e:',
    '            return {"ok": False, "code": "INVALID_ARGS", "message": f"Invalid regular expression: {e}"}',
    '    matches = []',
    '    scanned_files = 0',
    '    truncated = False',
    '    def match_globs(rel_path, name, globs):',
    '        for g in globs:',
    '            if fnmatch.fnmatch(rel_path, g) or fnmatch.fnmatch(name, g):',
    '                return True',
    '        return False',
    '    for dp, dns, fns in os.walk(search_root):',
    '        dns[:] = [d for d in sorted(dns) if d not in skip_dirs]',
    '        for fn in sorted(fns):',
    '            if len(matches) >= max_results:',
    '                truncated = True',
    '                break',
    '            full = os.path.join(dp, fn)',
    '            real_full = os.path.realpath(full)',
    '            if real_full != allowed_root and not real_full.startswith(allowed_root + os.sep):',
    '                continue',
    '            rel_search = os.path.relpath(full, search_root).replace(os.sep, "/")',
    '            rel_working = os.path.relpath(full, working_root).replace(os.sep, "/")',
    '            if exclude_globs and match_globs(rel_search, fn, exclude_globs):',
    '                continue',
    '            if include_globs and not match_globs(rel_search, fn, include_globs):',
    '                continue',
    '            if name_pat:',
    '                target_n = fn if case_sensitive else fn.lower()',
    '                pat_n = name_pat if case_sensitive else name_pat.lower()',
    '                target_r = rel_search if case_sensitive else rel_search.lower()',
    '                if not (fnmatch.fnmatch(target_n, pat_n) or fnmatch.fnmatch(target_r, pat_n)):',
    '                    continue',
    '            scanned_files += 1',
    '            if not regex:',
    '                try:',
    '                    sz = os.path.getsize(full)',
    '                except OSError:',
    '                    sz = None',
    '                matches.append({"path": rel_working, "name": fn, "size": sz})',
    '                continue',
    '            try:',
    '                sz = os.path.getsize(full)',
    '                if sz > max_file_bytes:',
    '                    continue',
    '                with open(full, "rb") as fh:',
    '                    raw = fh.read()',
    '            except OSError:',
    '                continue',
    '            if b"\\x00" in raw[:8192]:',
    '                continue',
    '            lines = raw.decode("utf-8", errors="replace").splitlines()',
    '            for line_idx, line_text in enumerate(lines):',
    '                if regex.search(line_text):',
    '                    item = {"path": rel_working, "line": line_idx + 1, "text": line_text[:400]}',
    '                    if context_lines > 0:',
    '                        b_start = max(0, line_idx - context_lines)',
    '                        a_end = min(len(lines), line_idx + context_lines + 1)',
    '                        item["before"] = [l[:300] for l in lines[b_start:line_idx]]',
    '                        item["after"] = [l[:300] for l in lines[line_idx + 1:a_end]]',
    '                    matches.append(item)',
    '                    if len(matches) >= max_results:',
    '                        truncated = True',
    '                        break',
    '        if truncated:',
    '            break',
    '    return {"ok": True, "matches": matches, "matchCount": len(matches), "scannedFiles": scanned_files, "truncated": truncated}',
    `print("${AI_KERNEL_JSON_MARKER}" + json.dumps(__kc_run(__kc_p), ensure_ascii=False))`
  ].join('\n');
}

export interface TailFileScriptParams {
  allowedRootAbsPath: string;
  targetAbsPath: string;
  lines: number;
  maxBytes: number;
}

export function buildTailFileScript(params: TailFileScriptParams): string {
  const payloadExpr = encodePythonJsonPayload(params);
  return [
    'import base64, json, os',
    `__kc_p = ${payloadExpr}`,
    'def __kc_run(p):',
    '    root = os.path.realpath(p["allowedRootAbsPath"])',
    '    target = os.path.realpath(p["targetAbsPath"])',
    '    if target != root and not target.startswith(root + os.sep):',
    '        return {"ok": False, "code": "OUT_OF_SCOPE", "message": "Target file is outside the allowed scope"}',
    '    if not os.path.exists(target):',
    '        return {"ok": False, "code": "NOT_FOUND", "message": f"File not found: {p[\'targetAbsPath\']}"}',
    '    if os.path.isdir(target):',
    '        return {"ok": False, "code": "INVALID_ARGS", "message": "Target is a directory, not a file"}',
    '    st = os.stat(target)',
    '    total_bytes = st.st_size',
    '    last_modified = int(st.st_mtime * 1000)',
    '    want_lines = max(1, min(500, int(p.get("lines", 100))))',
    '    max_bytes = max(1024, int(p.get("maxBytes", 256 * 1024)))',
    '    if total_bytes == 0:',
    '        return {"ok": True, "content": "", "returnedLines": 0, "returnedBytes": 0, "totalBytes": 0, "truncatedByBytes": False, "lastModified": last_modified}',
    '    chunk_size = 65536',
    '    buf = bytearray()',
    '    pos = total_bytes',
    '    truncated_by_bytes = False',
    '    with open(target, "rb") as fh:',
    '        while pos > 0:',
    '            read_size = min(chunk_size, pos)',
    '            pos -= read_size',
    '            fh.seek(pos)',
    '            chunk = fh.read(read_size)',
    '            buf[0:0] = chunk',
    '            if buf.count(b"\\n") > want_lines:',
    '                break',
    '            if len(buf) >= max_bytes:',
    '                truncated_by_bytes = pos > 0',
    '                break',
    '    if b"\\x00" in buf[:8192]:',
    '        return {"ok": False, "code": "BINARY_FILE", "message": "Binary file detected; cannot read tail lines as text"}',
    '    text = bytes(buf).decode("utf-8", errors="replace")',
    '    all_lines = text.splitlines()',
    '    tail_lines = all_lines[-want_lines:]',
    '    out_text = "\\n".join(tail_lines)',
    '    encoded = out_text.encode("utf-8")',
    '    if len(encoded) > max_bytes:',
    '        encoded = encoded[-max_bytes:]',
    '        out_text = encoded.decode("utf-8", errors="ignore")',
    '        tail_lines = out_text.splitlines()',
    '        truncated_by_bytes = True',
    '    return {"ok": True, "content": out_text, "returnedLines": len(tail_lines), "returnedBytes": len(out_text.encode("utf-8")), "totalBytes": total_bytes, "truncatedByBytes": truncated_by_bytes, "lastModified": last_modified}',
    `print("${AI_KERNEL_JSON_MARKER}" + json.dumps(__kc_run(__kc_p), ensure_ascii=False))`
  ].join('\n');
}

export interface RunShellScriptParams {
  command: string;
  cwdAbsPath: string;
  timeoutSeconds: number;
  maxOutputChars: number;
  env?: Record<string, string>;
}

export function buildRunShellScript(params: RunShellScriptParams): string {
  const payloadExpr = encodePythonJsonPayload(params);
  return [
    'import base64, json, os, signal, subprocess, time',
    `__kc_p = ${payloadExpr}`,
    'def __kc_run(p):',
    '    cwd = p["cwdAbsPath"]',
    '    if not os.path.isdir(cwd):',
    '        cwd = "/kaggle/working" if os.path.isdir("/kaggle/working") else os.getcwd()',
    '    env = os.environ.copy()',
    '    if isinstance(p.get("env"), dict):',
    '        for k, v in p["env"].items():',
    '            env[str(k)] = str(v)',
    '    timeout_s = max(1, min(150, int(p.get("timeoutSeconds", 60))))',
    '    max_chars = max(1000, min(200000, int(p.get("maxOutputChars", 32000))))',
    '    t0 = time.monotonic()',
    '    proc = subprocess.Popen(["bash", "-lc", p["command"]], cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, errors="replace", start_new_session=True)',
    '    timed_out = False',
    '    try:',
    '        out, err = proc.communicate(timeout=timeout_s)',
    '    except subprocess.TimeoutExpired:',
    '        timed_out = True',
    '        try:',
    '            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)',
    '        except Exception:',
    '            proc.kill()',
    '        out, err = proc.communicate()',
    '    dur_ms = int((time.monotonic() - t0) * 1000)',
    '    trunc = False',
    '    if len(out) > max_chars:',
    '        out = out[:max_chars] + f"\\n...[truncated {len(out) - max_chars} chars]"',
    '        trunc = True',
    '    if len(err) > max_chars:',
    '        err = err[:max_chars] + f"\\n...[truncated {len(err) - max_chars} chars]"',
    '        trunc = True',
    '    return {"ok": (not timed_out) and (proc.returncode == 0), "exitCode": proc.returncode, "timedOut": timed_out, "stdout": out, "stderr": err, "cwd": cwd, "durationMs": dur_ms, "truncated": trunc}',
    `print("${AI_KERNEL_JSON_MARKER}" + json.dumps(__kc_run(__kc_p), ensure_ascii=False))`
  ].join('\n');
}

export interface StartJobScriptParams {
  jobId: string;
  name: string;
  command: string;
  cwdAbsPath: string;
  logFileAbsPath?: string;
  env?: Record<string, string>;
}

export function buildStartJobScript(params: StartJobScriptParams): string {
  const payloadExpr = encodePythonJsonPayload(params);
  return [
    'import base64, json, os, subprocess, sys, time',
    `__kc_p = ${payloadExpr}`,
    'def __kc_run(p):',
    '    jobs_dir = "/tmp/.kc_jobs"',
    '    job_id = p["jobId"]',
    '    job_dir = os.path.join(jobs_dir, job_id)',
    '    os.makedirs(job_dir, exist_ok=True)',
    '    cwd = p["cwdAbsPath"]',
    '    if not os.path.isdir(cwd):',
    '        os.makedirs(cwd, exist_ok=True)',
    '    log_file = p.get("logFileAbsPath") or os.path.join(job_dir, "output.log")',
    '    log_parent = os.path.dirname(log_file)',
    '    if log_parent:',
    '        os.makedirs(log_parent, exist_ok=True)',
    '    meta_path = os.path.join(job_dir, "meta.json")',
    '    runner_path = os.path.join(job_dir, "runner.py")',
    '    started_at = int(time.time() * 1000)',
    '    env_overrides = p.get("env") if isinstance(p.get("env"), dict) else {}',
    '    runner_code = """import json, os, subprocess, sys, time\\n',
    'cfg = json.loads(sys.argv[1])\\n',
    'meta_path = cfg["metaPath"]\\n',
    'env = os.environ.copy()\\n',
    'for k, v in (cfg.get("env") or {}).items():\\n',
    '    env[str(k)] = str(v)\\n',
    'def write_meta(data):\\n',
    '    tmp = meta_path + ".tmp"\\n',
    '    with open(tmp, "w", encoding="utf-8") as fh:\\n',
    '        json.dump(data, fh, ensure_ascii=False)\\n',
    '    os.replace(tmp, meta_path)\\n',
    'with open(cfg["logFile"], "ab", buffering=0) as log_fh:\\n',
    '    proc = subprocess.Popen(["bash", "-lc", cfg["command"]], cwd=cfg["cwd"], env=env, stdout=log_fh, stderr=subprocess.STDOUT, start_new_session=True)\\n',
    '    pgid = os.getpgid(proc.pid)\\n',
    '    meta = {\\n',
    '        "jobId": cfg["jobId"],\\n',
    '        "name": cfg["name"],\\n',
    '        "command": cfg["command"],\\n',
    '        "cwd": cfg["cwd"],\\n',
    '        "logFile": cfg["logFile"],\\n',
    '        "pid": proc.pid,\\n',
    '        "pgid": pgid,\\n',
    '        "supervisorPid": os.getpid(),\\n',
    '        "status": "running",\\n',
    '        "startedAt": cfg["startedAt"],\\n',
    '    }\\n',
    '    write_meta(meta)\\n',
    '    rc = proc.wait()\\n',
    '    try:\\n',
    '        with open(meta_path, "r", encoding="utf-8") as fh:\\n',
    '            cur = json.load(fh)\\n',
    '    except Exception:\\n',
    '        cur = meta\\n',
    '    if cur.get("status") != "stopped":\\n',
    '        cur["status"] = "exited"\\n',
    '    cur["exitCode"] = rc\\n',
    '    cur["endedAt"] = int(time.time() * 1000)\\n',
    '    write_meta(cur)\\n',
    '"""',
    '    with open(runner_path, "w", encoding="utf-8") as fh:',
    '        fh.write(runner_code)',
    '    cfg = {"jobId": job_id, "name": p["name"], "command": p["command"], "cwd": cwd, "logFile": log_file, "metaPath": meta_path, "startedAt": started_at, "env": env_overrides}',
    '    subprocess.Popen([sys.executable, runner_path, json.dumps(cfg)], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)',
    '    deadline = time.monotonic() + 5.0',
    '    meta = None',
    '    while time.monotonic() < deadline:',
    '        if os.path.exists(meta_path):',
    '            try:',
    '                with open(meta_path, "r", encoding="utf-8") as fh:',
    '                    meta = json.load(fh)',
    '                break',
    '            except Exception:',
    '                pass',
    '        time.sleep(0.05)',
    '    if not meta:',
    '        return {"ok": False, "code": "INTERNAL_ERROR", "message": "Timed out starting background job; metadata not found"}',
    '    return {"ok": True, "job": meta}',
    `print("${AI_KERNEL_JSON_MARKER}" + json.dumps(__kc_run(__kc_p), ensure_ascii=False))`
  ].join('\n');
}

export interface JobLogsScriptParams {
  jobId?: string;
  tailLines: number;
  maxBytes: number;
  /** Set false during wait-polling to avoid re-reading log files on every tick. */
  includeLogs?: boolean;
}

export function buildJobLogsScript(params: JobLogsScriptParams): string {
  const payloadExpr = encodePythonJsonPayload(params);
  return [
    'import base64, json, os, time',
    `__kc_p = ${payloadExpr}`,
    'def __kc_pid_alive(pid):',
    '    if not isinstance(pid, int) or pid <= 0:',
    '        return False',
    '    try:',
    '        os.kill(pid, 0)',
    '        return True',
    '    except OSError:',
    '        return False',
    'def __kc_tail(path, want_lines, max_bytes):',
    '    if not path or not os.path.exists(path):',
    '        return "", 0, 0, False',
    '    total_bytes = os.path.getsize(path)',
    '    if total_bytes == 0:',
    '        return "", 0, 0, False',
    '    buf = bytearray()',
    '    pos = total_bytes',
    '    trunc = False',
    '    with open(path, "rb") as fh:',
    '        while pos > 0:',
    '            rs = min(65536, pos)',
    '            pos -= rs',
    '            fh.seek(pos)',
    '            buf[0:0] = fh.read(rs)',
    '            if buf.count(b"\\n") > want_lines:',
    '                break',
    '            if len(buf) >= max_bytes:',
    '                trunc = pos > 0',
    '                break',
    '    lines = bytes(buf).decode("utf-8", errors="replace").splitlines()[-want_lines:]',
    '    out = "\\n".join(lines)',
    '    enc = out.encode("utf-8")',
    '    if len(enc) > max_bytes:',
    '        out = enc[-max_bytes:].decode("utf-8", errors="ignore")',
    '        lines = out.splitlines()',
    '        trunc = True',
    '    return out, len(lines), total_bytes, trunc',
    'def __kc_load_meta(job_dir):',
    '    mp = os.path.join(job_dir, "meta.json")',
    '    if not os.path.exists(mp):',
    '        return None',
    '    with open(mp, "r", encoding="utf-8") as fh:',
    '        m = json.load(fh)',
    '    alive = __kc_pid_alive(m.get("pid"))',
    '    if m.get("status") == "running" and not alive:',
    '        m["status"] = "exited"',
    '    m["alive"] = alive',
    '    lf = m.get("logFile")',
    '    m["logBytes"] = os.path.getsize(lf) if lf and os.path.exists(lf) else 0',
    '    now_ms = int(time.time() * 1000)',
    '    end_ms = m.get("endedAt") or now_ms',
    '    if m.get("startedAt"):',
    '        m["durationMs"] = max(0, end_ms - int(m["startedAt"]))',
    '    return m',
    'def __kc_run(p):',
    '    jobs_dir = "/tmp/.kc_jobs"',
    '    job_id = p.get("jobId")',
    '    if not job_id:',
    '        if not os.path.isdir(jobs_dir):',
    '            return {"ok": True, "jobs": []}',
    '        jobs = []',
    '        for name in sorted(os.listdir(jobs_dir)):',
    '            jd = os.path.join(jobs_dir, name)',
    '            if os.path.isdir(jd):',
    '                try:',
    '                    m = __kc_load_meta(jd)',
    '                    if m:',
    '                        jobs.append(m)',
    '                except Exception:',
    '                    pass',
    '        jobs.sort(key=lambda x: x.get("startedAt", 0), reverse=True)',
    '        return {"ok": True, "jobs": jobs}',
    '    jd = os.path.join(jobs_dir, job_id)',
    '    m = __kc_load_meta(jd)',
    '    if not m:',
    '        return {"ok": False, "code": "NOT_FOUND", "message": f"Background job not found: {job_id}"}',
    '    if p.get("includeLogs") is False:',
    '        return {"ok": True, "job": m}',
    '    tail_text, returned_lines, total_bytes, trunc = __kc_tail(m.get("logFile"), max(1, min(500, int(p.get("tailLines", 100)))), max(1024, int(p.get("maxBytes", 256 * 1024))))',
    '    return {"ok": True, "job": m, "logs": tail_text, "returnedLines": returned_lines, "logBytes": total_bytes, "truncatedByBytes": trunc}',
    `print("${AI_KERNEL_JSON_MARKER}" + json.dumps(__kc_run(__kc_p), ensure_ascii=False))`
  ].join('\n');
}

export interface StopJobScriptParams {
  jobId: string;
  force: boolean;
}

export function buildStopJobScript(params: StopJobScriptParams): string {
  const payloadExpr = encodePythonJsonPayload(params);
  return [
    'import base64, json, os, signal, time',
    `__kc_p = ${payloadExpr}`,
    'def __kc_pid_alive(pid):',
    '    if not isinstance(pid, int) or pid <= 0:',
    '        return False',
    '    try:',
    '        os.kill(pid, 0)',
    '        return True',
    '    except OSError:',
    '        return False',
    'def __kc_run(p):',
    '    job_id = p["jobId"]',
    '    mp = os.path.join("/tmp/.kc_jobs", job_id, "meta.json")',
    '    if not os.path.exists(mp):',
    '        return {"ok": False, "code": "NOT_FOUND", "message": f"Background job not found: {job_id}"}',
    '    with open(mp, "r", encoding="utf-8") as fh:',
    '        m = json.load(fh)',
    '    pid = m.get("pid")',
    '    pgid = m.get("pgid") or pid',
    '    was_alive = __kc_pid_alive(pid)',
    '    sig_sent = None',
    '    if was_alive:',
    '        sig = signal.SIGKILL if p.get("force") else signal.SIGTERM',
    '        sig_sent = "SIGKILL" if p.get("force") else "SIGTERM"',
    '        try:',
    '            os.killpg(pgid, sig)',
    '        except ProcessLookupError:',
    '            pass',
    '        except Exception:',
    '            try:',
    '                os.kill(pid, sig)',
    '            except Exception:',
    '                pass',
    '        deadline = time.monotonic() + 2.0',
    '        while time.monotonic() < deadline and __kc_pid_alive(pid):',
    '            time.sleep(0.05)',
    '        if __kc_pid_alive(pid):',
    '            sig_sent = "SIGKILL"',
    '            try:',
    '                os.killpg(pgid, signal.SIGKILL)',
    '            except Exception:',
    '                try:',
    '                    os.kill(pid, signal.SIGKILL)',
    '                except Exception:',
    '                    pass',
    '            time.sleep(0.1)',
    '    m["status"] = "stopped"',
    '    if not m.get("endedAt"):',
    '        m["endedAt"] = int(time.time() * 1000)',
    '    tmp = mp + ".tmp"',
    '    with open(tmp, "w", encoding="utf-8") as fh:',
    '        json.dump(m, fh, ensure_ascii=False)',
    '    os.replace(tmp, mp)',
    '    m["alive"] = __kc_pid_alive(pid)',
    '    return {"ok": True, "wasRunning": was_alive, "signalSent": sig_sent, "job": m}',
    `print("${AI_KERNEL_JSON_MARKER}" + json.dumps(__kc_run(__kc_p), ensure_ascii=False))`
  ].join('\n');
}
