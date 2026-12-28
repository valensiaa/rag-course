/**
 * Chunk the MDN markdown docs for the RAG pipeline.
 *
 * Usage:  npm run chunk-docs
 *         npx tsx scripts/chunk-docs.ts [docsDir] [outFile]
 *
 * Strategy ("document structure based chunking"):
 *   1. Parse the YAML frontmatter of every markdown file.
 *   2. Split the body into sections at markdown headings (ignoring `#` lines
 *      inside fenced code blocks), tracking the heading hierarchy.
 *   3. Run each section through LangChain's markdown-aware
 *      RecursiveCharacterTextSplitter, so oversized sections are broken on
 *      structural boundaries (sub-headings, code fences, paragraphs, lines…)
 *      before falling back to words/characters.
 *   4. Map every chunk back to its 1-based start/end line in the source file.
 */
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";
import { parse as parseYaml } from "yaml";

const DOCS_DIR = path.resolve(process.argv[2] ?? "mdn-docs");
const OUT_FILE = path.resolve(process.argv[3] ?? "chunks.json");
const CHUNK_SIZE = 1000;
const CHUNK_OVERLAP = 150;

type Frontmatter = Record<string, unknown>;

interface Section {
  /** Text of the nearest heading (the doc title for the preamble). */
  heading: string;
  /** 1–6 for real headings, 0 for the preamble before the first heading. */
  headingLevel: number;
  /** Doc title followed by every ancestor heading, ending with `heading`. */
  headingPath: string[];
  /** 0-based index of the section's first line in the source file. */
  startLine: number;
  text: string;
}

export interface ChunkMetadata {
  source: string;
  filePath: string;
  chunkIndex: number;
  totalChunks: number;
  startLine: number;
  endLine: number;
  documentMetadata: Frontmatter;
  /** Heading hierarchy, e.g. "Lexical scoping > Scoping with let and const"; null before the first heading. */
  headingContext: string | null;
  characterCount: number;
  wordCount: number;
}

export interface Chunk {
  id: string;
  content: string;
  metadata: ChunkMetadata;
}

async function findMarkdownFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return findMarkdownFiles(full);
      return Promise.resolve(entry.name.endsWith(".md") ? [full] : []);
    }),
  );
  return nested.flat().sort();
}

/** Returns the parsed frontmatter and the line index where the body starts. */
function parseFrontmatter(lines: string[]): { frontmatter: Frontmatter; bodyStart: number } {
  if (lines[0]?.trim() !== "---") return { frontmatter: {}, bodyStart: 0 };
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === "---");
  if (end === -1) return { frontmatter: {}, bodyStart: 0 };
  const parsed = parseYaml(lines.slice(1, end).join("\n")) ?? {};
  return { frontmatter: parsed as Frontmatter, bodyStart: end + 1 };
}

function splitIntoSections(lines: string[], bodyStart: number, title: string): Section[] {
  const sections: Section[] = [];
  const stack: { level: number; text: string }[] = [];
  let current: Section = { heading: title, headingLevel: 0, headingPath: [title], startLine: bodyStart, text: "" };
  let buffer: string[] = [];
  let fence: string | null = null;

  const flush = () => {
    current.text = buffer.join("\n");
    sections.push(current);
  };

  for (let i = bodyStart; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (fence === null) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
    }

    const headingMatch = fence === null && !fenceMatch ? line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/) : null;
    if (headingMatch) {
      flush();
      const level = headingMatch[1].length;
      const text = headingMatch[2];
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
      stack.push({ level, text });
      current = { heading: text, headingLevel: level, headingPath: [title, ...stack.map((h) => h.text)], startLine: i, text: "" };
      buffer = [];
    }
    buffer.push(line);
  }
  flush();

  // Drop sections with no content besides their own heading line; their
  // heading still survives in the headingPath of the sub-sections below.
  return sections.filter((s) => {
    const body = s.headingLevel === 0 ? s.text : s.text.split("\n").slice(1).join("\n");
    return body.trim().length > 0;
  });
}

const lineOf = (text: string, offset: number) => text.slice(0, offset).split("\n").length - 1;

async function chunkFile(file: string, splitter: RecursiveCharacterTextSplitter): Promise<Chunk[]> {
  const source = path.relative(process.cwd(), file);
  const lines = (await readFile(file, "utf8")).replace(/\r\n/g, "\n").split("\n");
  const { frontmatter, bodyStart } = parseFrontmatter(lines);
  const title = typeof frontmatter.title === "string" ? frontmatter.title : path.basename(path.dirname(file));

  const chunks: Chunk[] = [];
  for (const section of splitIntoSections(lines, bodyStart, title)) {
    const pieces = await splitter.splitText(section.text);
    let searchFrom = 0;
    for (const piece of pieces) {
      // Pieces are trimmed substrings of the section, in order (with overlap),
      // so searching forward from the previous piece's start locates each one.
      let offset = section.text.indexOf(piece, searchFrom);
      if (offset === -1) offset = section.text.indexOf(piece);
      if (offset === -1) throw new Error(`Could not locate chunk in ${source} (section "${section.heading}")`);
      searchFrom = offset + 1;

      // A heading or code fence split off on its own carries no content (the
      // heading is already in the metadata), so don't emit it as a chunk.
      if (/^(#{1,6}\s[^\n]*|`{3,}|~{3,})$/.test(piece)) continue;

      const chunkIndex = chunks.length;
      chunks.push({
        id: `${source}_chunk_${chunkIndex}`,
        content: piece,
        metadata: {
          source,
          filePath: file,
          chunkIndex,
          totalChunks: 0, // filled in once the whole file is chunked
          startLine: section.startLine + lineOf(section.text, offset) + 1,
          endLine: section.startLine + lineOf(section.text, offset + piece.length) + 1,
          documentMetadata: frontmatter,
          headingContext: section.headingLevel === 0 ? null : section.headingPath.slice(1).join(" > "),
          characterCount: piece.length,
          wordCount: piece.split(/\s+/).filter(Boolean).length,
        },
      });
    }
  }
  for (const chunk of chunks) chunk.metadata.totalChunks = chunks.length;
  return chunks;
}

async function main() {
  const splitter = RecursiveCharacterTextSplitter.fromLanguage("markdown", {
    chunkSize: CHUNK_SIZE,
    chunkOverlap: CHUNK_OVERLAP,
  });

  const files = await findMarkdownFiles(DOCS_DIR);
  const chunks: Chunk[] = [];
  for (const file of files) {
    const fileChunks = await chunkFile(file, splitter);
    chunks.push(...fileChunks);
    console.log(`${String(fileChunks.length).padStart(4)}  ${path.relative(process.cwd(), file)}`);
  }

  await writeFile(OUT_FILE, JSON.stringify({ chunks }, null, 2) + "\n");
  console.log(`\nWrote ${chunks.length} chunks from ${files.length} files to ${path.relative(process.cwd(), OUT_FILE)}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
