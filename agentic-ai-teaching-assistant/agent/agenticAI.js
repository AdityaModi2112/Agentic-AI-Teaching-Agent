import fetch from "node-fetch";
import dotenv from "dotenv";
import { jsonrepair } from "jsonrepair";

dotenv.config();
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

/* ---------------- JSON parse helpers ---------------- */
function stripCodeFences(s = "") {
  return s.replace(/```json/gi, "").replace(/```/g, "").trim();
}
function extractJsonSubstring(s = "") {
  const first = s.indexOf("{");
  const last = s.lastIndexOf("}");
  if (first === -1 || last === -1 || last <= first) return s;
  return s.slice(first, last + 1);
}
function safeParseJson(rawText = "") {
  const text = extractJsonSubstring(stripCodeFences(rawText))
    .replace(/\u201c|\u201d/g, '"')
    .replace(/\u2018|\u2019/g, "'")
    .replace(/,\s*(\}|\])/g, "$1");
  try {
    return JSON.parse(text);
  } catch {
    try {
      return JSON.parse(jsonrepair(text));
    } catch (e2) {
      return { __parse_error: true, cleaned: text, raw: rawText, error: String(e2) };
    }
  }
}

/* ---------------- Gemini caller ---------------- */
export async function callGemini(contents) {
  const resp = await fetch(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=" +
      GEMINI_API_KEY,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contents }),
    }
  );
  const data = await resp.json();
  const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
  if (!raw) return { error: "Gemini returned no content", raw: data };

  const parsed = safeParseJson(raw);
  if (parsed?.__parse_error) {
    return { error: "Malformed JSON from model", cleaned: parsed.cleaned };
  }
  return parsed;
}

/* ---------------- Simple markdown→HTML fallback ---------------- */
function mdToHtml(md = "") {
  let s = (md || "").trim();

  // emphasis
  s = s.replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/__(.*?)__/g, "<strong>$1</strong>");
  s = s.replace(/\*(.*?)\*/g, "<em>$1</em>");

  // headings -> h3
  s = s.replace(/^###\s?(.*)$/gm, "<h3>$1</h3>");
  s = s.replace(/^##\s?(.*)$/gm, "<h3>$1</h3>");
  s = s.replace(/^#\s?(.*)$/gm, "<h3>$1</h3>");

  // lists (unordered + ordered)
  s = s.replace(
    /(^|\n)(?:\s*[-*]\s.+\n?)+/g,
    (block) => {
      const items = block
        .trim()
        .split(/\n+/)
        .map((line) => line.replace(/^\s*[-*]\s?/, "").trim())
        .filter(Boolean)
        .map((li) => `<li>${li}</li>`)
        .join("");
      return `\n<ul>${items}</ul>\n`;
    }
  );
  s = s.replace(
    /(^|\n)(?:\s*\d+\.\s.+\n?)+/g,
    (block) => {
      const items = block
        .trim()
        .split(/\n+/)
        .map((line) => line.replace(/^\s*\d+\.\s?/, "").trim())
        .filter(Boolean)
        .map((li) => `<li>${li}</li>`)
        .join("");
      return `\n<ol>${items}</ol>\n`;
    }
  );

  // paragraphs
  s = s
    .split(/\n{2,}/)
    .map((para) =>
      /^<(h3|ul|ol|li|\/ul|\/ol|blockquote)/.test(para.trim())
        ? para
        : `<p>${para.trim()}</p>`
    )
    .join("\n");

  // final safety: remove any stray **
  s = s.replace(/\*\*/g, "");
  return s;
}

/* ---------------- main generator ---------------- */
export async function generateTeachingContent({
  topic,
  gradeLevel,
  reference,
  durationMinutes,
  proficiencyNotes,
  blooms = ["Remember", "Understand", "Apply", "Analyze", "Evaluate", "Create"],
  difficultySplit = { easy: 4, medium: 4, hard: 2 },
  questionTypes = ["MCQ"],
  conversationHistory = [],
}) {
  if (!reference) return { error: "Reference content or a PDF is required" };

  // normalize difficulty split to exactly 10
  const total =
    (difficultySplit.easy || 0) +
    (difficultySplit.medium || 0) +
    (difficultySplit.hard || 0);
  const tgt = 10;
  let split = { ...difficultySplit };
  if (total !== tgt) {
    const scaled = {
      easy: Math.max(0, Math.round((difficultySplit.easy || 0) * tgt / Math.max(1, total))),
      medium: Math.max(0, Math.round((difficultySplit.medium || 0) * tgt / Math.max(1, total))),
      hard: Math.max(0, Math.round((difficultySplit.hard || 0) * tgt / Math.max(1, total))),
    };
    let sum = scaled.easy + scaled.medium + scaled.hard;
    while (sum < tgt) { scaled.medium++; sum++; }
    while (sum > tgt) { if (scaled.hard > 0) scaled.hard--; else if (scaled.medium > 0) scaled.medium--; else scaled.easy--; sum--; }
    split = scaled;
  }
let contents = [];

  if (conversationHistory.length > 0) {
    // When refining, add a new instruction to the history
    const lastUserMessage = conversationHistory.pop(); // Get the user's latest message
    const refinementInstruction = `
      **CRITICAL REFINEMENT INSTRUCTION:**
      A user has requested a change to the previous JSON output. Their instruction is: "${lastUserMessage.parts[0].text}"

      Your task is to regenerate the ENTIRE JSON object, incorporating the user's requested change.
      You MUST return the complete JSON structure with all original keys ("lesson_summary_html", "quiz", "ppt", etc.), even if some fields are unchanged.
      DO NOT respond with only the changed part or a simple text message. The output must be the full JSON object.
    `;
    
    // Rebuild the history with the new, more explicit instruction
    const refinedUserMessage = { role: 'user', parts: [{ text: refinementInstruction }] };
    contents = [...conversationHistory, refinedUserMessage];

  }  else {
    // Otherwise, create the initial prompt
    const initialPrompt = `You are an advanced AI Teaching Assistant. Your primary goal is to generate educational materials STRICTLY based on the reference content provided.

INPUT
- Topic: ${topic || "To be inferred from content"}
- Grade Level: ${gradeLevel || "To be inferred from content"}
- Learner Profile: ${proficiencyNotes || "general"}
- Duration Minutes: ${durationMinutes || "not specified"}
- Reference Content (This is your ONLY source of truth. Base your entire output on this):
${reference}
- Bloom Levels Allowed: ${blooms.join(", ")}
- Difficulty Split (must sum to 10): ${JSON.stringify(split)}
- Preferred Question Types: ${questionTypes.join(", ")}

TASKS
**CRITICAL INSTRUCTION: If the 'Reference Content' is empty, short, your ONLY output must be a JSON object with an error field: {"error": "The provided reference content is insufficient to generate a lesson."}. Do not attempt to generate content from your own knowledge.**
1) LESSON SUMMARY (ADAPTIVE & TIME-BOXED)
Return the summary as CLEAN HTML (no Markdown). Use only: <section>, <h3>, <p>, <ul>, <ol>, <li>, <strong>, <em>, <hr>.
- ~700–1000 words in 4 sections: Introduction, Core Concepts, Applications, Wrap-up. Highlights the headings. Have a one line space before the heading.
- Make it engaging: 1 analogy, 1 short interactive prompt (think–pair–share), and 1 clear worked example.
- End with an "Exit Ticket" (1 quick question).
- Keep wording age-appropriate for the stated grade.
- No asterisks, no code fences, no Markdown.

2) PACING PLAN
Array of { "chunk": "Intro|Core|Practice|Wrap-up", "minutes": number } that sums to durationMinutes if provided; otherwise provide a reasonable 15–20 minute plan.

3) QUIZ (BLOOM'S + DIFFICULTY + RATIONALE)
Exactly 10 items. Each item must include: taxonomyLevel (one of ${blooms.join(
    ", "
  )}), difficulty ("easy"|"medium"|"hard"), and a 1–2 sentence rationale.
For MCQ: 4 options, single correct answer.

4) PRESENTATION CONTENT (MIN 8 SLIDES)
Array of { "slide_title": "...", "bullet_points": ["15–40 words(optional) each x5"] } — no Markdown characters. I pdf is uploaded i want every topic in the ppt not such few slides. in this it should contain explanations not questions.

STRICT JSON ONLY (no Markdown, comments, or trailing commas):
{
  "lesson_summary_html": "<section>...</section>",
  "pacing_plan": [{"chunk":"Intro","minutes":3},{"chunk":"Core","minutes":10}],
  "quiz": [{"type":"MCQ","question":"...","options":["A","B","C","D"],"answer":"B","taxonomyLevel":"Analyze","difficulty":"medium","rationale":"..."}],
  "ppt": [{"slide_title":"...","bullet_points":["...","...","...","...","..."]}]
}`;
    contents = [{ role: 'user', parts: [{ text: initialPrompt }] }];
  }
  const parsed = await callGemini(contents);
  if (parsed.error) return parsed;

  let {
    lesson_summary_html,
    lesson_summary, // in case model returned old field
    pacing_plan,
    quiz,
    ppt,
  } = parsed;

  // Fallbacks & cleanup
  let html = (lesson_summary_html || "").trim();
  if (!html && lesson_summary) html = mdToHtml(lesson_summary);
  if (html.includes("**")) html = html.replace(/\*\*/g, "");

  pacing_plan = Array.isArray(pacing_plan) ? pacing_plan : [];
  quiz = Array.isArray(quiz) ? quiz : [];
  ppt = Array.isArray(ppt) ? ppt : [];

  return {
    lesson_summary_html: html,
    lesson_summary: html ? undefined : (lesson_summary || ""),
    pacing_plan,
    quiz,
    ppt,
  };
}
