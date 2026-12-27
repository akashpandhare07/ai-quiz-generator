"""Safe server-side text extraction from uploaded notes documents.

Supported: PDF, DOCX, PPTX, XLSX, ODT, ODP, ODS (Office/OpenDocument
are ZIP+XML, parsed with the standard library only), plus plain-text
formats TXT, MD, CSV, TSV, HTML/HTM and RTF. PDF uses pypdf (pure
Python). Legacy binary .doc/.ppt/.xls are rejected with a clear
message - they need conversion to the modern format first.

Safety: the caller enforces the upload size; here we additionally cap
ZIP entry count and total uncompressed size (zip-bomb defence), cap
PDF pages, reject encrypted PDFs, verify magic bytes match the file
extension, never write the upload to disk, never follow external
references, and cap the extracted text length.
"""
import csv
import html
import io
import re
import zipfile
import xml.etree.ElementTree as ET

MAX_TEXT_CHARS = 200_000          # same cap as pasted notes
MAX_ZIP_ENTRIES = 2_000
MAX_ZIP_UNCOMPRESSED = 50 * 1024 * 1024   # 50 MB total inflated
MAX_ZIP_ENTRY = 20 * 1024 * 1024          # 20 MB per XML part
MAX_PDF_PAGES = 200

TEXT_EXTENSIONS = {"txt", "md", "markdown", "csv", "tsv", "log"}
ZIP_EXTENSIONS = {"docx", "pptx", "xlsx", "odt", "odp", "ods"}
SUPPORTED_EXTENSIONS = TEXT_EXTENSIONS | ZIP_EXTENSIONS | {
    "pdf", "html", "htm", "rtf"}


class ExtractError(ValueError):
    """User-facing extraction failure (message is safe to show)."""


def _clean(text):
    text = text.replace("\x00", " ")
    text = re.sub(r"[ \t\r\f\v]+", " ", text)
    text = re.sub(r"\n[ \n]+", "\n", text)
    return text.strip()


def _finish(text, fmt):
    text = _clean(text)
    if not text:
        raise ExtractError(
            "No readable text was found in this file. If it is a "
            "scanned/image document, paste the text manually instead.")
    truncated = len(text) > MAX_TEXT_CHARS
    if truncated:
        text = text[:MAX_TEXT_CHARS].rsplit(" ", 1)[0].strip()
    return {"notes": text, "format": fmt, "characters": len(text),
            "words": len(text.split()), "truncated": truncated}


# ---- plain text -------------------------------------------------------

def _decode(data):
    for encoding in ("utf-8-sig", "utf-16", "cp1252"):
        try:
            return data.decode(encoding)
        except (UnicodeDecodeError, LookupError):
            continue
    return data.decode("utf-8", errors="replace")


def _extract_text(data, ext):
    text = _decode(data)
    if ext in ("csv", "tsv"):
        delimiter = "\t" if ext == "tsv" else ","
        try:
            rows = csv.reader(io.StringIO(text), delimiter=delimiter)
            text = "\n".join(
                ". ".join(cell.strip() for cell in row if cell.strip())
                for row in rows)
        except csv.Error:
            pass  # fall back to the raw text
    return text


def _extract_html(data):
    text = _decode(data)
    text = re.sub(r"(?is)<(script|style)[^>]*>.*?</\1>", " ", text)
    text = re.sub(r"(?i)</(p|div|li|tr|h[1-6]|blockquote)>", "\n", text)
    text = re.sub(r"(?i)<br\s*/?>", "\n", text)
    text = re.sub(r"<[^>]+>", " ", text)
    return html.unescape(text)


def _extract_rtf(data):
    text = _decode(data)
    if not text.lstrip().startswith("{\\rtf"):
        raise ExtractError("This file does not look like a valid RTF "
                           "document.")
    # Drop font/colour tables and other destination groups, then the
    # control words themselves. Good enough for notes; not a renderer.
    text = re.sub(r"\{\\\*(?:[^{}]|\{[^{}]*\})*\}", " ", text)
    text = re.sub(r"\{\\(?:fonttbl|colortbl|stylesheet|info)"
                  r"(?:[^{}]|\{[^{}]*\})*\}", " ", text)
    text = re.sub(r"\\'([0-9a-fA-F]{2})",
                  lambda m: bytes([int(m.group(1), 16)]).decode(
                      "cp1252", errors="replace"), text)
    text = re.sub(r"\\u(-?\d+)\??",
                  lambda m: chr(int(m.group(1)) % 65536), text)
    text = re.sub(r"\\(par|line|tab)\b ?", "\n", text)
    text = re.sub(r"\\[a-zA-Z]+-?\d* ?", " ", text)
    return text.replace("{", " ").replace("}", " ")


# ---- PDF --------------------------------------------------------------

def _extract_pdf(data):
    try:
        from pypdf import PdfReader
        from pypdf.errors import PdfReadError
    except ImportError as exc:  # pragma: no cover - dependency missing
        raise ExtractError(
            "PDF support is not installed on the server.") from exc
    try:
        reader = PdfReader(io.BytesIO(data))
        if reader.is_encrypted:
            # Try the empty password (common for "protected" PDFs that
            # only restrict printing); a real password means reject.
            try:
                if not reader.decrypt(""):
                    raise ExtractError(
                        "This PDF is password-protected. Remove the "
                        "password and upload it again.")
            except ExtractError:
                raise
            except Exception as exc:
                raise ExtractError(
                    "This PDF is password-protected. Remove the "
                    "password and upload it again.") from exc
        if len(reader.pages) > MAX_PDF_PAGES:
            raise ExtractError(
                f"This PDF has too many pages (max {MAX_PDF_PAGES}). "
                "Split it and upload the needed part.")
        parts = []
        total = 0
        for page in reader.pages:
            page_text = page.extract_text() or ""
            parts.append(page_text)
            total += len(page_text)
            if total > MAX_TEXT_CHARS * 2:
                break  # _finish truncates; stop reading huge PDFs
        return "\n".join(parts)
    except ExtractError:
        raise
    except Exception as exc:
        raise ExtractError(
            "This PDF could not be read. It may be corrupted or "
            "scanned images only.") from exc


# ---- ZIP-based Office / OpenDocument ----------------------------------

def _open_zip(data):
    try:
        archive = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as exc:
        raise ExtractError(
            "This file is not a valid document (it may be corrupted "
            "or renamed).") from exc
    infos = archive.infolist()
    if len(infos) > MAX_ZIP_ENTRIES:
        raise ExtractError("This document has too many parts to read "
                           "safely.")
    if sum(i.file_size for i in infos) > MAX_ZIP_UNCOMPRESSED:
        raise ExtractError("This document expands to too much data "
                           "to read safely.")
    return archive


def _read_part(archive, name):
    try:
        info = archive.getinfo(name)
    except KeyError:
        return None
    if info.file_size > MAX_ZIP_ENTRY:
        raise ExtractError("A part of this document is too large to "
                           "read safely.")
    return archive.read(name)


def _parse_xml(xml_bytes):
    try:
        return ET.fromstring(xml_bytes)
    except ET.ParseError as exc:
        raise ExtractError("This document could not be read (invalid "
                           "internal XML).") from exc


def _xml_text(xml_bytes, text_tags, break_tags=()):
    """Join the text of `text_tags` elements; `break_tags` end a line.

    ElementTree never resolves external entities, and the part size
    is capped before parsing, so XXE / entity-expansion attacks have
    no room to work.
    """
    root = _parse_xml(xml_bytes)
    lines, current = [], []

    def flush():
        line = "".join(current).strip()
        if line:
            lines.append(line)
        current.clear()

    def walk(elem):
        tag = elem.tag.rsplit("}", 1)[-1]
        if tag in text_tags:
            # itertext covers nested runs/spans inside this element.
            current.append("".join(elem.itertext()))
            if tag in break_tags:
                flush()
            return
        for child in elem:
            walk(child)
        if tag in break_tags:
            flush()

    walk(root)
    flush()
    return "\n".join(lines)


def _extract_docx(archive):
    parts = []
    names = sorted(
        n for n in archive.namelist()
        if n == "word/document.xml"
        or re.fullmatch(r"word/(header|footer)\d*\.xml", n))
    if "word/document.xml" not in names:
        raise ExtractError("This file does not look like a Word "
                           "(.docx) document.")
    for name in names:
        parts.append(_xml_text(_read_part(archive, name),
                               {"t"}, {"p"}))
    return "\n".join(parts)


def _extract_pptx(archive):
    slides = sorted(
        (n for n in archive.namelist()
         if re.fullmatch(r"ppt/slides/slide\d+\.xml", n)),
        key=lambda n: int(re.search(r"(\d+)", n).group(1)))
    if not slides:
        raise ExtractError("This file does not look like a PowerPoint "
                           "(.pptx) presentation.")
    parts = []
    for index, name in enumerate(slides, 1):
        text = _xml_text(_read_part(archive, name), {"t"}, {"p"})
        if text:
            parts.append(f"Slide {index}. {text}")
    # Speaker notes often carry the real teaching content.
    notes = sorted(
        (n for n in archive.namelist()
         if re.fullmatch(r"ppt/notesSlides/notesSlide\d+\.xml", n)),
        key=lambda n: int(re.search(r"(\d+)", n).group(1)))
    for name in notes:
        text = _xml_text(_read_part(archive, name), {"t"}, {"p"})
        if text:
            parts.append(text)
    return "\n".join(parts)


def _extract_xlsx(archive):
    shared = []
    raw = _read_part(archive, "xl/sharedStrings.xml")
    if raw:
        root = _parse_xml(raw)
        for item in root:
            shared.append("".join(
                node.text or "" for node in item.iter()
                if node.tag.rsplit("}", 1)[-1] == "t"))
    sheets = sorted(
        n for n in archive.namelist()
        if re.fullmatch(r"xl/worksheets/sheet\d+\.xml", n))
    if not sheets:
        raise ExtractError("This file does not look like an Excel "
                           "(.xlsx) workbook.")
    lines = []
    for name in sheets:
        root = _parse_xml(_read_part(archive, name))
        for row in root.iter():
            if row.tag.rsplit("}", 1)[-1] != "row":
                continue
            cells = []
            for cell in row:
                if cell.tag.rsplit("}", 1)[-1] != "c":
                    continue
                value = next(
                    (n.text for n in cell
                     if n.tag.rsplit("}", 1)[-1] in ("v", "t")), None)
                if value is None:
                    continue
                if cell.get("t") == "s":
                    try:
                        value = shared[int(value)]
                    except (ValueError, IndexError):
                        continue
                cells.append(str(value).strip())
            line = ". ".join(c for c in cells if c)
            if line:
                lines.append(line)
    return "\n".join(lines)


def _extract_opendocument(archive):
    raw = _read_part(archive, "content.xml")
    if raw is None:
        raise ExtractError("This file does not look like an "
                           "OpenDocument file.")
    return _xml_text(raw, {"p", "h"}, {"p", "h", "table-row"})


# ---- entry point -------------------------------------------------------

def extract_notes(filename, data):
    """Extract notes text from an uploaded document.

    Returns {notes, format, characters, words, truncated}.
    Raises ExtractError with a user-safe message on any problem.
    """
    name = (filename or "").strip()
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    if ext in ("doc", "ppt", "xls"):
        raise ExtractError(
            f"Old .{ext} files are not supported. Open the file and "
            f"save it as .{ext}x, then upload again.")
    if ext not in SUPPORTED_EXTENSIONS:
        supported = ", ".join(
            sorted(SUPPORTED_EXTENSIONS)).upper()
        raise ExtractError(
            f"Unsupported file type. Upload one of: {supported}.")
    if not data:
        raise ExtractError("The uploaded file is empty.")

    if ext == "pdf":
        if not data.lstrip()[:5].startswith(b"%PDF-"):
            raise ExtractError("This file does not look like a valid "
                               "PDF document.")
        return _finish(_extract_pdf(data), "PDF")
    if ext in ZIP_EXTENSIONS:
        if not data.startswith(b"PK\x03\x04"):
            raise ExtractError(
                "This file does not look like a valid document "
                "(it may be corrupted or renamed).")
        archive = _open_zip(data)
        extractor = {"docx": _extract_docx, "pptx": _extract_pptx,
                     "xlsx": _extract_xlsx}.get(
                         ext, _extract_opendocument)
        return _finish(extractor(archive), ext.upper())
    if ext in ("html", "htm"):
        return _finish(_extract_html(data), "HTML")
    if ext == "rtf":
        return _finish(_extract_rtf(data), "RTF")
    return _finish(_extract_text(data, ext), ext.upper())
