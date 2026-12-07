import Anthropic from "@anthropic-ai/sdk";
import { Client } from "@notionhq/client";
import { buildPrompt } from "./prompt_ger.js";

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const notion = new Client({ auth: process.env.NOTION_TOKEN });

const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
  "Accept-Language": "en-US,en;q=0.9",
};

// TikTok's oEmbed no longer returns `title` (the caption), so fall back to
// reading the caption from the video page's embedded JSON.
export async function fetchCaption(videoUrl) {
  try {
    const oembedRes = await fetch(
      `https://www.tiktok.com/oembed?url=${encodeURIComponent(videoUrl)}`
    );
    const oembed = await oembedRes.json();
    if (oembed.title) return oembed.title;
    console.log("oEmbed returned no title:", oembedRes.status, JSON.stringify(oembed).slice(0, 300));
  } catch (e) {
    console.log("oEmbed failed:", e.message);
  }

  const pageRes = await fetch(videoUrl, { headers: BROWSER_HEADERS });
  const html = await pageRes.text();
  const match = html.match(
    /<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/
  );
  if (!match) {
    console.log("Video page has no rehydration data:", pageRes.status, html.length);
    return "";
  }
  const data = JSON.parse(match[1]);
  return (
    data.__DEFAULT_SCOPE__?.["webapp.video-detail"]?.itemInfo?.itemStruct?.desc || ""
  );
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ message: "❌ Method not allowed" });
  }

  const { url } = req.body;
  if (!url) {
    return res.status(400).json({ message: "❌ TikTok URL missing" });
  }

  try {
    // 1. Resolve URL if shortened
    let resolvedUrl = url;
    if (url.includes("vm.tiktok.com") || url.includes("vt.tiktok.com")) {
      const response = await fetch(url, { redirect: "follow" });
      resolvedUrl = response.url;
    }

    // 2. URL bereinigen – Parameter entfernen
    const urlObj = new URL(resolvedUrl);
    resolvedUrl = `${urlObj.origin}${urlObj.pathname}`;

    // 2. Fetch TikTok caption
    const caption = await fetchCaption(resolvedUrl);
    console.log("Resolved URL:", resolvedUrl, "| Caption:", caption);

    // 3. Validate caption
    const cleanCaption = caption.replace(/#\w+/g, "").trim();
    if (!cleanCaption) {
      return res.status(400).json({
        message: `❌ Caption contains no recipe information (URL: ${resolvedUrl}, caption length: ${caption.length})`,
      });
    }

    // 4. Duplicate check
    const existing = await notion.databases.query({
      database_id: process.env.NOTION_DATABASE_ID,
      filter: {
        property: "TikTok URL",
        url: { equals: resolvedUrl },
      },
    });

    if (existing.results.length > 0) {
      const name = existing.results[0].properties.Name.title[0]?.plain_text;
      return res.status(409).json({
        message: `⚠️ Already saved: ${name}`,
      });
    }

    // 5. Extract recipes with Claude
    const response = await anthropic.messages.create({
      model: "claude-haiku-4-5-20251001",
      max_tokens: 2048,
      messages: [
        {
          role: "user",
          content: buildPrompt(caption),
        },
      ],
    });

    // 6. Parse response
    const raw = response.content[0].text.replace(/```json|```/g, "").trim();
    const recipes = JSON.parse(raw);

    if (!Array.isArray(recipes) || recipes.length === 0) {
      return res.status(400).json({
        message: "❌ No recipe found in caption",
      });
    }

    // 7. Create a Notion page for each recipe
    const saved = [];

    for (const recipe of recipes) {
      await notion.pages.create({
        parent: { database_id: process.env.NOTION_DATABASE_ID },
        properties: {
          Name: {
            title: [{ text: { content: recipe.name } }],
          },
          Kategorie: {
            select: { name: recipe.category },
          },
          Zutaten: {
            multi_select: recipe.ingredient_tags.map((tag) => ({ name: tag })),
          },
          "TikTok URL": {
            url: resolvedUrl,
          },
        },
        children: [
          {
            object: "block",
            type: "heading_2",
            heading_2: {
              rich_text: [{ text: { content: "Zutaten" } }],
            },
          },
          ...recipe.ingredient_detail.map((ingredient) => ({
            object: "block",
            type: "bulleted_list_item",
            bulleted_list_item: {
              rich_text: [{ text: { content: ingredient } }],
            },
          })),
          {
            object: "block",
            type: "heading_2",
            heading_2: {
              rich_text: [{ text: { content: "Zubereitung" } }],
            },
          },
          ...(recipe.servings ? [{
            object: "block",
            type: "paragraph",
            paragraph: {
              rich_text: [{
                text: { content: `🍽️ ${recipe.servings}` },
                annotations: { italic: true, color: "gray" }
              }]
            }
          }] : []),
          ...recipe.preparation.map((step) => ({
            object: "block",
            type: "numbered_list_item",
            numbered_list_item: {
              rich_text: [{ text: { content: step } }],
            },
          })),
        ],
      });

      saved.push(recipe.name);
    }

    // 8. Success message
    const successMessage = saved.length === 1
      ? `✅ "${saved[0]}" has been saved!`
      : `✅ ${saved.length} recipes saved:\n${saved.map((n) => `• ${n}`).join("\n")}`;

    return res.status(200).json({ message: successMessage });

  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: "❌ Error: " + error.message });
  }
}