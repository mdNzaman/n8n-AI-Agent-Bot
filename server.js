"use strict";

require("dotenv").config();
const { App } = require("@slack/bolt");
const Anthropic = require("@anthropic-ai/sdk");
const OpenAI = require("openai");
const { GoogleGenerativeAI } = require("@google/generative-ai");
const https = require("https");
const fs = require("fs");
const path = require("path");

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  appToken: process.env.SLACK_APP_LEVEL_TOKEN,
  socketMode: true,
});

// In-memory DM session state keyed by user
const dmState = new Map();

// Anthropic client
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

async function generateN8nPlan(sessionData) {
  const system =
    "You are an expert n8n architect. Produce precise, unambiguous build instructions. Return only the plan, no chit-chat.";
  const user = `Create a complete n8n build plan for this AI Agent request.

Requirements:
- Include each node to add in order
- For every node: exact type, key configuration fields (names and values/placeholders), and credentials required
- Mention any external API keys/credentials needed
- Include any webhook URLs/Slack configs the user must set
- Keep steps concrete and ready-to-build

Context:
- Description: ${sessionData.description}
- Trigger: ${sessionData.trigger}
- Services/APIs: ${sessionData.services}
- Final Output: ${sessionData.output}
- Constraints/Credentials: ${sessionData.constraints}

Output format:
1) Overview
2) Nodes (ordered list): For each node -> Name, Type, Purpose, Config (fields with example values), Credentials
3) Connections (which node to which)
4) Environment/Secrets to set
5) Testing steps
`;

  // Try Anthropic first
  try {
    const response = await anthropic.messages.create({
      model: "claude-3-5-sonnet-latest",
      max_tokens: 2000,
      temperature: 0.2,
      system,
      messages: [{ role: "user", content: user }],
    });

    const content =
      response &&
      response.content &&
      response.content[0] &&
      response.content[0].type === "text"
        ? response.content[0].text
        : "Unable to generate plan.";
    return content;
  } catch (err) {
    console.error(
      "Anthropic error, attempting OpenAI fallback",
      err && err.message ? err.message : err
    );
  }

  // Fallback to OpenAI
  try {
    const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
    const completion = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      temperature: 0.2,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    });
    const text =
      completion.choices &&
      completion.choices[0] &&
      completion.choices[0].message &&
      completion.choices[0].message.content
        ? completion.choices[0].message.content
        : "Unable to generate plan.";
    return text;
  } catch (e) {
    console.error("OpenAI fallback failed", e && e.message ? e.message : e);
    // Try Gemini as an additional fallback
    try {
      const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
      const model = genAI.getGenerativeModel({ model: "gemini-2.0-flash" });
      const prompt = `${system}\n\n${user}`;
      const result = await model.generateContent(prompt);
      const text =
        result && result.response && result.response.text
          ? result.response.text()
          : null;
      if (text) return text;
    } catch (gerr) {
      console.error(
        "Gemini fallback failed",
        gerr && gerr.message ? gerr.message : gerr
      );
    }
    // Deterministic template-based plan as a last resort
    const trigger = (sessionData.trigger || "").toLowerCase();
    const services = (sessionData.services || "").toLowerCase();
    const nodes = [];
    if (trigger.includes("schedule")) {
      nodes.push(
        "1. Cron (Trigger)\n   - Type: Cron\n   - Config: Every day 08:00"
      );
    } else if (trigger.includes("slack")) {
      nodes.push(
        "1. Slack Trigger\n   - Type: Slack Trigger\n   - Config: Event app_mention"
      );
    } else if (trigger.includes("webhook")) {
      nodes.push(
        "1. Webhook (Trigger)\n   - Type: Webhook\n   - Config: POST /your-path"
      );
    } else {
      nodes.push("1. Manual Trigger\n   - Type: Manual Trigger");
    }
    if (services.includes("gmail")) {
      nodes.push(
        "2. Gmail\n   - Type: Gmail\n   - Config: Get Many; Query label:Finance OR subject:Invoice/Statement"
      );
    } else if (services.includes("email")) {
      nodes.push(
        "2. Email Read IMAP\n   - Type: IMAP\n   - Config: INBOX; SUBJECT contains Invoice/Statement"
      );
    }
    nodes.push(
      "3. Function (Code)\n   - Purpose: Parse date, vendor, amount, invoice, currency"
    );
    nodes.push("4. IF (Dedup)\n   - Purpose: Skip if invoice exists in sheet");
    if (services.includes("google sheets") || services.includes("sheet")) {
      nodes.push(
        "5. Google Sheets\n   - Type: Google Sheets\n   - Config: Append row to Finance sheet"
      );
    }
    if (services.includes("slack")) {
      nodes.push(
        "6. Slack\n   - Type: Slack\n   - Config: Post summary to #finance"
      );
    }
    return [
      "1) Overview",
      `Build an n8n workflow to: ${sessionData.description}`,
      "",
      "2) Nodes (ordered list)",
      nodes.join("\n"),
      "",
      "3) Connections",
      "Trigger -> Email -> Parse -> IF -> Sheets -> Slack",
      "",
      "4) Environment/Secrets",
      "- Gmail/IMAP credentials, Google Sheets OAuth2, Slack Bot Token",
      "- SHEET_ID=<your sheet id>",
      "",
      "5) Testing",
      "- Run with sample emails; verify rows and summary",
    ].join("\n");
  }
}

async function getGeminiClarifications(sessionData) {
  try {
    const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
    const model = genAI.getGenerativeModel({ model: "gemini-2.0-flash" });
    const prompt = `You are a requirements analyst for building n8n workflows. Based on the user's current info, ask up to 3 short, specific clarification questions that remove ambiguity. If everything is clear, respond with "NONE".

Context:
- Description: ${sessionData.description}
- Trigger: ${sessionData.trigger}
- Services/APIs: ${sessionData.services}
- Final Output: ${sessionData.output}
- Constraints/Credentials: ${sessionData.constraints}

Return format:
1) question one
2) question two
3) question three`;
    const res = await model.generateContent(prompt);
    const text = res && res.response && res.response.text ? res.response.text() : '';
    if (!text || text.trim().toUpperCase().includes('NONE')) return [];
    const questions = text
      .split(/\r?\n/)
      .map((l) => l.replace(/^\s*\d+\)\s*/, '').trim())
      .filter((l) => l.length > 0)
      .slice(0, 3);
    return questions;
  } catch (e) {
    console.error('gemini clarification error', e && e.message ? e.message : e);
    return [];
  }
}

// Respond to mentions to verify bot works
app.event("app_mention", async ({ event, client, say, context }) => {
  try {
    const threadTs = event.thread_ts || event.ts;
    await say({
      text: "👋 I'm online. I'll guide you to build an n8n AI Agent. Tell me your idea in text or drop a voice note.",
      thread_ts: threadTs,
    });
  } catch (err) {
    console.error("app_mention error", err);
  }
});

// Respond to direct messages as well
app.message(async ({ message, say }) => {
  try {
    // Only auto-respond in DMs
    if (message && message.channel_type === "im") {
      const userId = message.user;
      let text = (message.text || "").trim();

      // If audio file attached, try to fetch and transcribe with Gemini
      if (message.files && message.files.length > 0) {
        const audioFile = message.files.find((f) =>
          ["audio/mpeg", "audio/wav", "audio/x-wav", "audio/webm", "audio/mp4"].includes(f.mimetype)
        );
        if (audioFile && audioFile.url_private_download) {
          try {
            await say("Got your voice note. Transcribing...");
            const transcript = await transcribeWithGemini(audioFile.url_private_download);
            if (transcript) {
              text = transcript;
              await say(`Transcript: ${transcript.slice(0, 500)}`);
            } else {
              await say("Sorry, I couldn't transcribe the audio.");
            }
          } catch (te) {
            console.error("transcription error", te);
            await say("Transcription failed. Please try text for now.");
          }
        }
      }

      const session = dmState.get(userId) || { step: 0, data: {}, clarify: { queue: [], answers: [] } };

      // Clarification follow-ups flow
      if (session.step === 'clarify') {
        // record answer to current question
        session.clarify.answers.push(text);
        const nextIdx = session.clarify.answers.length;
        if (nextIdx < session.clarify.queue.length) {
          dmState.set(userId, session);
          await say(session.clarify.queue[nextIdx]);
          return;
        }
        // merge answers into notes and continue to plan
        session.data.notes = (session.data.notes || '') + '\nClarifications: ' + session.clarify.queue.map((q, i) => `Q: ${q} A: ${session.clarify.answers[i] || ''}`).join(' | ');
        session.step = 6; // proceed to plan generation
        dmState.set(userId, session);
        await say("Thanks! I have all the details. Generating your plan...");
        try {
          const plan = await generateN8nPlan(session.data);
          const summary = `Summary:\n- Description: ${session.data.description}\n- Trigger: ${session.data.trigger}\n- Services: ${session.data.services}\n- Output: ${session.data.output}\n- Constraints: ${session.data.constraints}`;
          await say(summary);
          const chunks = [];
          const chunkSize = 3500;
          for (let i = 0; i < plan.length; i += chunkSize) chunks.push(plan.slice(i, i + chunkSize));
          for (const chunk of chunks) await say(chunk);
          // Write minimal n8n workflow JSON export (clarify path)
          try {
            const outDir = path.join(process.cwd(), "output");
            if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
            const workflow = buildMinimalN8nWorkflow(session.data, plan);
            const filePath = path.join(outDir, "workflow.json");
            fs.writeFileSync(filePath, JSON.stringify(workflow, null, 2));
            await say(`Saved n8n workflow JSON to output/workflow.json on the server.`);
          } catch (werr) {
            console.error("write workflow (clarify) error", werr);
          }
        } catch (e) {
          console.error('plan error post-clarify', e);
          await say('Sorry, I had trouble generating the plan. Please try again.');
        } finally {
          dmState.delete(userId);
        }
        return;
      }

      if (session.step === 0) {
        session.step = 1;
        dmState.set(userId, session);
        await say("Great! Briefly describe the AI Agent you want in n8n.");
        return;
      }

async function transcribeWithGemini(fileUrl) {
  const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
  const model = genAI.getGenerativeModel({ model: "gemini-2.0-flash" });
  const fileBytes = await fetchSlackPrivateFile(fileUrl);
  if (!fileBytes) return null;
  const mimeType = "audio/mpeg"; // Slack may send mp3/webm/mp4; for simplicity
  const content = [
    { text: "Transcribe the following audio to plain text." },
    {
      inlineData: {
        data: fileBytes.toString("base64"),
        mimeType,
      },
    },
  ];
  const result = await model.generateContent({ contents: [{ role: "user", parts: content }] });
  const out = result && result.response && result.response.text ? result.response.text() : null;
  return out;
}

function fetchSlackPrivateFile(url) {
  return new Promise((resolve, reject) => {
    const opts = {
      headers: { Authorization: `Bearer ${process.env.SLACK_BOT_TOKEN}` },
    };
    https
      .get(url, opts, (res) => {
        const data = [];
        res
          .on("data", (chunk) => data.push(chunk))
          .on("end", () => resolve(Buffer.concat(data)))
          .on("error", reject);
      })
      .on("error", reject);
  });
}

function buildMinimalN8nWorkflow(data, planText) {
  const now = new Date().toISOString();

  // Helper to create node with defaults
  let nextId = 1;
  const nid = () => String(nextId++);

  // Decide trigger
  const triggerText = (data.trigger || '').toLowerCase();
  const useCron = triggerText.includes('schedule');
  const useWebhook = triggerText.includes('webhook');
  const triggerNode = useCron
    ? {
        id: nid(),
        name: 'Cron',
        type: 'n8n-nodes-base.cron',
        typeVersion: 1,
        position: [260, 200],
        parameters: {
          mode: 'everyDay',
          // 08:00 placeholder; users can adjust in n8n UI
          hours: 8,
          minutes: 0,
        },
      }
    : useWebhook
    ? {
        id: nid(),
        name: 'Webhook',
        type: 'n8n-nodes-base.webhook',
        typeVersion: 1,
        position: [260, 200],
        parameters: {
          httpMethod: 'POST',
          path: 'your-path',
          responseMode: 'onReceived',
          responseData: 'allEntries',
          options: {},
        },
      }
    : {
        id: nid(),
        name: 'Manual Trigger',
        type: 'n8n-nodes-base.manualTrigger',
        typeVersion: 1,
        position: [260, 200],
        parameters: {},
      };

  // Gmail read/search
  const gmailNode = {
    id: nid(),
    name: 'Gmail',
    type: 'n8n-nodes-base.gmail',
    typeVersion: 1,
    position: [520, 200],
    parameters: {
      resource: 'message',
      operation: 'getAll',
      additionalFields: {
        q: 'label:Finance OR subject:Invoice OR subject:Statement',
        includeSpamTrash: false,
        // Optional: from: 'me@example.com'
      },
    },
  };

  // Function parse
  const functionNode = {
    id: nid(),
    name: 'Extract Email Details',
    type: 'n8n-nodes-base.function',
    typeVersion: 1,
    position: [780, 200],
    parameters: {
      functionCode: `const email = $json;

// Extract common headers
const headers = (email.payload && email.payload.headers) || [];
const getHeader = (n) => {
  const h = headers.find(h => h.name === n);
  return h ? h.value : '';
};

const dateHeader = getHeader('Date');
const fromHeader = getHeader('From');

let body = '';
try {
  if (email.payload && email.payload.parts) {
    const txt = email.payload.parts.find(p => p.mimeType === 'text/plain');
    body = (txt && txt.body && txt.body.data) || (email.payload.parts[0] && email.payload.parts[0].body && email.payload.parts[0].body.data) || '';
  } else if (email.payload && email.payload.body && email.payload.body.data) {
    body = email.payload.body.data;
  }
  body = Buffer.from(body, 'base64').toString('utf-8');
} catch {}

let vendor = (body.match(/Vendor:\s*(.*)/i) || [])[1] || '';
let amount = (body.match(/Amount:\s*([0-9.,]+)/i) || [])[1] || '';
let invoiceNumber = (body.match(/Invoice\s*Number:\s*([A-Za-z0-9-]+)/i) || [])[1] || '';
let currency = (body.match(/Currency:\s*([A-Z]{3})/i) || [])[1] || '';

return [{ json: {
  date: (new Date(dateHeader || Date.now())).toISOString().split('T')[0],
  sender: fromHeader,
  vendor,
  amount,
  invoiceNumber,
  currency,
  emailId: email.id || ''
}}];`
    },
  };

  // Google Sheets Lookup
  const gsLookup = {
    id: nid(),
    name: 'Google Sheets - Lookup',
    type: 'n8n-nodes-base.googleSheets',
    typeVersion: 3,
    position: [1040, 200],
    parameters: {
      operation: 'lookup',
      sheetId: '1abcDEF...',
      range: 'Finance!A:Z',
      lookupColumn: 'Invoice Number',
      lookupValue: '={{$json["invoiceNumber"]}}',
      returnAllMatches: false,
    },
  };

  // IF node for dedup
  const ifNode = {
    id: nid(),
    name: 'IF - Duplicate?',
    type: 'n8n-nodes-base.if',
    typeVersion: 2,
    position: [1300, 200],
    parameters: {
      conditions: {
        string: [
          {
            value1: '={{$json["0"] && $json["0"].rowIndex}}',
            operation: 'isEmpty',
          },
        ],
      },
    },
  };

  // NoOp for duplicates (false branch)
  const noopNode = {
    id: nid(),
    name: 'NoOp - Duplicate',
    type: 'n8n-nodes-base.noOp',
    typeVersion: 1,
    position: [1560, 80],
    parameters: {},
  };

  // Google Sheets Append (true branch)
  const gsAppend = {
    id: nid(),
    name: 'Google Sheets - Append',
    type: 'n8n-nodes-base.googleSheets',
    typeVersion: 3,
    position: [1560, 240],
    parameters: {
      operation: 'append',
      sheetId: '1abcDEF...',
      range: 'Finance!A:F',
      options: {
        valueInputMode: 'USER_ENTERED',
      },
      values: [
        [
          '={{$json["date"]}}',
          '={{$json["sender"]}}',
          '={{$json["vendor"]}}',
          '={{$json["amount"]}}',
          '={{$json["invoiceNumber"]}}',
          '={{$json["currency"]}}',
        ],
      ],
    },
  };

  // Slack summary
  const slackNode = {
    id: nid(),
    name: 'Slack - Summary',
    type: 'n8n-nodes-base.slack',
    typeVersion: 3,
    position: [1820, 240],
    parameters: {
      resource: 'message',
      operation: 'post',
      channel: '#finance',
      text: 'Added invoice {{$json["invoiceNumber"]}} for {{$json["vendor"]}} amount {{$json["amount"]}} {{$json["currency"]}}',
    },
  };

  const nodes = [
    triggerNode,
    gmailNode,
    functionNode,
    gsLookup,
    ifNode,
    noopNode,
    gsAppend,
    slackNode,
  ];

  // Build connections by node name
  const connections = {
    [triggerNode.name]: {
      main: [[{ node: gmailNode.name, type: 'main', index: 0 }]],
    },
    [gmailNode.name]: {
      main: [[{ node: functionNode.name, type: 'main', index: 0 }]],
    },
    [functionNode.name]: {
      main: [[{ node: gsLookup.name, type: 'main', index: 0 }]],
    },
    [gsLookup.name]: {
      main: [[{ node: ifNode.name, type: 'main', index: 0 }]],
    },
    [ifNode.name]: {
      main: [
        // true branch (no duplicate): index 0
        [{ node: gsAppend.name, type: 'main', index: 0 }],
        // false branch (duplicate): index 1
        [{ node: noopNode.name, type: 'main', index: 0 }],
      ],
    },
    [gsAppend.name]: {
      main: [[{ node: slackNode.name, type: 'main', index: 0 }]],
    },
  };

  return {
    name: `AI Agent: ${truncateStr(data.description || 'workflow', 40)}`,
    nodes,
    connections,
    active: false,
    settings: {},
    meta: {
      templateCredsSetup: [],
      instanceId: '',
      createdAt: now,
      planPreview: truncateStr(planText || '', 5000),
    },
    pinData: {},
  };
}

function truncateStr(str, max) {
  if (!str) return '';
  if (str.length <= max) return str;
  return str.slice(0, max - 3) + '...';
}

      if (session.step === 1) {
        session.data.description = text;
        session.step = 2;
        dmState.set(userId, session);
        await say(
          "What triggers this workflow? (e.g., Slack message, schedule, webhook)"
        );
        return;
      }

      if (session.step === 2) {
        session.data.trigger = text;
        session.step = 3;
        dmState.set(userId, session);
        await say(
          "What external services or APIs are involved? (e.g., Google Sheets, Notion)"
        );
        return;
      }

      if (session.step === 3) {
        session.data.services = text;
        session.step = 4;
        dmState.set(userId, session);
        await say(
          "What should be the final output? (e.g., Slack message, email, database write)"
        );
        return;
      }

      if (session.step === 4) {
        session.data.output = text;
        session.step = 5;
        dmState.set(userId, session);
        await say("Any constraints or credentials we should consider?");
        return;
      }

      if (session.step === 5) {
        session.data.constraints = text;
        // Ask Gemini for clarifications first
        const questions = await getGeminiClarifications(session.data);
        if (questions.length > 0) {
          session.step = 'clarify';
          session.clarify = { queue: questions, answers: [] };
          dmState.set(userId, session);
          await say("I have a few quick questions to clarify:");
          await say(questions[0]);
          return;
        }
        // If no clarifications, proceed to plan
        session.step = 6;
        dmState.set(userId, session);
        await say("Thanks! I'm generating your exact n8n build plan...");
        try {
          const plan = await generateN8nPlan(session.data);
          const summary = `Summary:\n- Description: ${session.data.description}\n- Trigger: ${session.data.trigger}\n- Services: ${session.data.services}\n- Output: ${session.data.output}\n- Constraints: ${session.data.constraints}`;
          await say(summary);
          const chunks = [];
          const chunkSize = 3500;
          for (let i = 0; i < plan.length; i += chunkSize) chunks.push(plan.slice(i, i + chunkSize));
          for (const chunk of chunks) await say(chunk);

          // Write minimal n8n workflow JSON export
          try {
            const outDir = path.join(process.cwd(), "output");
            if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
            const workflow = buildMinimalN8nWorkflow(session.data, plan);
            const filePath = path.join(outDir, "workflow.json");
            fs.writeFileSync(filePath, JSON.stringify(workflow, null, 2));
            await say(`Saved n8n workflow JSON to output/workflow.json on the server.`);
          } catch (werr) {
            console.error("write workflow error", werr);
          }
        } catch (e) {
          console.error("plan error", e);
          await say("Sorry, I had trouble generating the plan. Please try again.");
        } finally {
          dmState.delete(userId);
        }
        return;
      }
    }
  } catch (err) {
    console.error("dm message handler error", err);
  }
});

// Start the app
(async () => {
  try {
    await app.start();
    console.log("⚡️ Slack Bolt app is running in Socket Mode!");
    console.log(
      "Scopes should include app_mentions:read, chat:write; events: app_mention, message.im"
    );
  } catch (error) {
    console.error("Failed to start Slack app", error);
    process.exit(1);
  }
})();
