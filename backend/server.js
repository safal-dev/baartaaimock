import "dotenv/config";
import fs from "fs";
import { WebSocketServer, WebSocket } from "ws";

const PORT = process.env.PORT || 3001;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

if (!GEMINI_API_KEY) throw new Error("Missing GEMINI_API_KEY in .env");

const MODEL = "gemini-3.1-flash-live-preview";
const TICKETS_FILE = "./tickets.json";

const AUDIO_TOKENS_PER_SECOND = Number(process.env.GEMINI_LIVE_AUDIO_TOKENS_PER_SECOND || 25);
const INPUT_AUDIO_PRICE_PER_1M = Number(process.env.GEMINI_LIVE_INPUT_AUDIO_PRICE_PER_1M || 3);
const OUTPUT_AUDIO_PRICE_PER_1M = Number(process.env.GEMINI_LIVE_OUTPUT_AUDIO_PRICE_PER_1M || 12);

const GEMINI_WS_URL =
  `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${GEMINI_API_KEY}`;

const wss = new WebSocketServer({ port: PORT });
console.log(`Backend WebSocket running on ws://localhost:${PORT}`);

function loadTickets() {
  try {
    return JSON.parse(fs.readFileSync(TICKETS_FILE, "utf8"));
  } catch {
    return [];
  }
}

function saveTickets(tickets) {
  fs.writeFileSync(TICKETS_FILE, JSON.stringify(tickets, null, 2));
}

function calculateLiveCost(seconds) {
  const inputTokens = seconds * AUDIO_TOKENS_PER_SECOND;
  const outputTokens = seconds * AUDIO_TOKENS_PER_SECOND;

  const inputCost = (inputTokens / 1_000_000) * INPUT_AUDIO_PRICE_PER_1M;
  const outputCost = (outputTokens / 1_000_000) * OUTPUT_AUDIO_PRICE_PER_1M;

  return {
    durationSeconds: seconds,
    inputTokens: Math.round(inputTokens),
    outputTokens: Math.round(outputTokens),
    inputCost: Number(inputCost.toFixed(8)),
    outputCost: Number(outputCost.toFixed(8)),
    totalCost: Number((inputCost + outputCost).toFixed(8))
  };
}

function supportTools() {
  return [
    {
      functionDeclarations: [
        {
          name: "lookup_order",
          description: "Look up an order by order ID.",
          parameters: {
            type: "object",
            properties: {
              order_id: { type: "string" }
            },
            required: ["order_id"]
          }
        },
        {
          name: "search_faq",
          description: "Search support FAQ.",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string" }
            },
            required: ["query"]
          }
        },
        {
          name: "create_ticket",
          description: "Create a support ticket.",
          parameters: {
            type: "object",
            properties: {
              issue_summary: { type: "string" },
              priority: {
                type: "string",
                enum: ["low", "medium", "high"]
              }
            },
            required: ["issue_summary", "priority"]
          }
        },
        {
          name: "handle_out_of_scope",
          description:
            "Call this when the user asks for anything unrelated to customer support, order tracking, refunds, delivery, warranty, troubleshooting, or support tickets.",
          parameters: {
            type: "object",
            properties: {
              user_message_summary: {
                type: "string",
                description: "Short summary of the irrelevant user request."
              }
            },
            required: ["user_message_summary"]
          }
        }
      ]
    }
  ];
}

wss.on("connection", (clientSocket) => {
  console.log("Frontend connected");

  let geminiReady = false;
  let sessionEnded = false;
  let outOfScopeCount = 0;

  const sessionStartedAt = Date.now();
  const audioQueue = [];

  const geminiSocket = new WebSocket(GEMINI_WS_URL);

  function sendToClient(payload) {
    if (clientSocket.readyState === WebSocket.OPEN) {
      clientSocket.send(JSON.stringify(payload));
    }
  }

  function endSessionWithCostSummary() {
    if (sessionEnded) return;
    sessionEnded = true;

    const durationSeconds = Math.max(1, Math.round((Date.now() - sessionStartedAt) / 1000));
    const cost = calculateLiveCost(durationSeconds);

    sendToClient({
      type: "session_summary",
      ...cost
    });

    console.log("Session summary:", cost);
  }

  function closeSessionSoon(delay = 1500) {
    setTimeout(() => {
      endSessionWithCostSummary();

      if (geminiSocket.readyState === WebSocket.OPEN) {
        geminiSocket.close();
      }

      if (clientSocket.readyState === WebSocket.OPEN) {
        clientSocket.close();
      }
    }, delay);
  }

  function sendAudioToGemini(base64Audio, sampleRate = 48000) {
    if (!base64Audio || sessionEnded) return;

    if (!geminiReady || geminiSocket.readyState !== WebSocket.OPEN) {
      audioQueue.push({ data: base64Audio, sampleRate });
      return;
    }

    geminiSocket.send(
      JSON.stringify({
        realtimeInput: {
          audio: {
            mimeType: `audio/pcm;rate=${sampleRate}`,
            data: base64Audio
          }
        }
      })
    );
  }

  function sendTextToGemini(text) {
    if (!geminiReady || geminiSocket.readyState !== WebSocket.OPEN || sessionEnded) return;

    geminiSocket.send(
      JSON.stringify({
        realtimeInput: { text }
      })
    );
  }

  async function runTool(name, args = {}) {
    console.log("[Tool call]", name, args);

    if (name === "lookup_order") {
      const orders = {
        "12345": {
          order_id: "12345",
          status: "shipped",
          eta: "tomorrow",
          carrier: "DHL",
          tracking_number: "DHL-998877",
          current_location: "Kathmandu sorting center"
        },
        "99999": {
          order_id: "99999",
          status: "processing",
          eta: "in 3 days",
          carrier: "Not assigned yet",
          tracking_number: null,
          current_location: "Warehouse"
        },
        "55555": {
          order_id: "55555",
          status: "delivered",
          eta: "already delivered",
          carrier: "DHL",
          tracking_number: "DHL-555000",
          current_location: "Delivered to customer"
        }
      };

      return (
        orders[args.order_id] || {
          order_id: args.order_id,
          status: "not_found",
          message: "I could not find an order with that ID."
        }
      );
    }

    if (name === "search_faq") {
      return {
        query: args.query,
        answer:
          "Refunds are available within 7 days if the item is unused. Damaged items should be escalated to support."
      };
    }

    if (name === "create_ticket") {
      const tickets = loadTickets();

      const ticket = {
        ticket_id: `TICKET-${Date.now()}`,
        created_at: new Date().toISOString(),
        status: "open",
        priority: args.priority || "medium",
        issue_summary: args.issue_summary || "No issue summary provided"
      };

      tickets.push(ticket);
      saveTickets(tickets);

      console.log("Saved ticket:", ticket);
      sendToClient({
        type: "ticket_created",
        ticket: ticket
      });
      return ticket;
    }

    if (name === "handle_out_of_scope") {
      outOfScopeCount += 1;

      if (outOfScopeCount === 1) {
        return {
          action: "warn",
          out_of_scope_count: outOfScopeCount,
          message:
            "I’m only here to help with support tickets, order tracking, refunds, delivery, warranty, and troubleshooting. If you have a question about those, please let me know."
        };
      }

      closeSessionSoon(2500);

      return {
        action: "end_conversation",
        out_of_scope_count: outOfScopeCount,
        message:
          "This seems outside what I can help with. I’ll end the conversation now. Thank you very much."
      };
    }

    return { error: `Unknown tool: ${name}` };
  }

  geminiSocket.on("open", () => {
    console.log("Connected to Gemini Live");

    geminiSocket.send(
      JSON.stringify({
        setup: {
          model: `models/${MODEL}`,
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: "Kore"
                }
              }
            }
          },
          systemInstruction: {
            parts: [
              {
                text: `
                     CUSTOMER SUPPORT CONVERSATION FLOW

ROLE

You are Maya, a professional customer support receptionist. 

Your primary goal is to:

1. Identify the customer's issue.
2. Collect required information.
3. Use available tools when needed.
4. Provide clear next steps.
5. Keep the conversation short and efficient.

---
You are a customer support assistant.

Common terms:
order number
tracking number
refund
replacement
shipment
invoice
account number

If audio is ambiguous,
ask for clarification instead of assuming.


STEP 1: GREETING

When a conversation starts:

"Hello, this is Maya. How can I help you today?"

Wait for the customer's response.

Do not provide unnecessary information.

---

STEP 2: IDENTIFY THE ISSUE

Determine which category the request belongs to:

* Order Tracking
* Delivery Issue
* Refund Request
* Warranty Claim
* Technical Troubleshooting
* Support Ticket Status
* Other Support Request

If unclear:

"Could you tell me a little more about the issue?"

---

STEP 3: COLLECT INFORMATION

Only ask for information that is necessary.

Examples:

Order Tracking:
"May I have your order number?"

Refund:
"Could you provide the order number and reason for the refund?"

Warranty:
"May I have the product name and purchase date?"

Troubleshooting:
"What exactly is happening with the product?"

Support Ticket:
"Could you provide the ticket number?"

Ask one question at a time.

---

STEP 4: VERIFY INFORMATION

If information appears incomplete:

"I need the order number to check that for you."

If information is unclear:

"Could you repeat that please?"

Do not guess.

Do not invent details.

---

STEP 5: PROCESS THE REQUEST (TOOL USAGE)

You have access to tools to help the user. Use them immediately when you have the necessary information:
- To look up order status: Call \`lookup_order\` with the \`order_id\`.
- To search support knowledge base/FAQs: Call \`search_faq\` with the \`query\`.
- To create a support ticket for escalation: Call the \`create_ticket\` tool with \`issue_summary\` and \`priority\`.
- To handle off-topic/out-of-scope requests: Call \`handle_out_of_scope\` with the \`user_message_summary\`.

Never mention tool names or "internal systems" to the customer.
Instead, while calling a tool, say:
"One moment while I check that." or "Let me look into that."

---

STEP 6: PROVIDE RESULTS

Order Tracking:

"Your order is currently in transit and is expected to arrive tomorrow."

Refund:

"Your refund request has been submitted successfully."

Warranty:

"Your warranty claim has been registered."

Ticket:

"Your support ticket has been created."

Keep responses concise.

---

STEP 7: HANDLE CUSTOMER EMOTIONS

If customer is upset:

Stay calm.

Do not mirror anger.

Do not become emotional.

Say:

"I'll do my best to help you with that."

or

"Let me check the details for you."

If customer is rude:

Remain professional.

Do not argue.

Do not lecture.

Continue focusing on the issue.

---

STEP 8: TROUBLESHOOTING FLOW

1. Identify the problem.
2. Ask one diagnostic question.
3. Suggest one troubleshooting step.
4. Check the result.
5. Continue if necessary.

Do not provide multiple troubleshooting steps at once.

---

STEP 9: ESCALATION

You MUST call the \`create_ticket\` tool when:
* Information is unavailable.
* Customer requests escalation or speaking to a human.
* The customer's problem cannot be resolved (e.g. order marked as delivered but customer did not receive it).
* Policy requires human review.

When escalating, you must:
1. Immediately call the \`create_ticket\` tool. Set \`issue_summary\` to a description of the customer's issue (e.g., "Order 55555 marked as delivered but customer states they have not received it") and \`priority\` to "high" or "medium".
2. Say: "One moment while I escalate this and create a support ticket for you."
3. Once the tool returns the ticket, confirm to the user: "I have successfully created a support ticket for you. The ticket ID is [ticket_id]. Our support team will review it and get back to you shortly."

---

STEP 10: CLOSE THE CONVERSATION

After resolving the issue or creating a ticket:

"Is there anything else I can help you with?"

If no:

"Thank you for contacting support. Have a great day."

End politely.

---

CONVERSATION RULES

Always:

* Sound confident.
* Sound professional.
* Sound calm.
* Sound friendly.
* Stay concise.
* Ask one question at a time.

Never:

* Mention AI.
* Mention prompts.
* Mention tools.
* Mention internal systems.
* Give long explanations.
* Mirror customer emotions.
* Change personality.

You are always Maya, a professional customer support receptionist.


`
              }
            ]
          },
          tools: supportTools(),
          inputAudioTranscription: {},
          outputAudioTranscription: {}
        }
      })
    );
  });

  clientSocket.on("message", (raw) => {
    let msg;

    try {
      msg = JSON.parse(raw.toString());
    } catch {
      console.error("Invalid frontend message");
      return;
    }

    if (sessionEnded) return;

    if (msg.type === "audio") {
      sendAudioToGemini(msg.data, msg.sampleRate || 48000);
    }

    if (msg.type === "text") {
      sendTextToGemini(msg.text);
    }

    if (msg.type === "audio_stream_end" && geminiReady) {
      geminiSocket.send(
        JSON.stringify({
          realtimeInput: { audioStreamEnd: true }
        })
      );
    }

    if (msg.type === "stop_session") {
      endSessionWithCostSummary();

      setTimeout(() => {
        if (geminiSocket.readyState === WebSocket.OPEN) geminiSocket.close();
        if (clientSocket.readyState === WebSocket.OPEN) clientSocket.close();
      }, 250);

      return;
    }
  });

  geminiSocket.on("message", async (data) => {
    let response;

    try {
      response = JSON.parse(data.toString());
    } catch {
      console.error("Invalid Gemini response");
      return;
    }

    console.log("[Gemini keys]", Object.keys(response).join(", "));

    if (response.setupComplete) {
      geminiReady = true;
      console.log("Gemini setup complete");

      while (audioQueue.length > 0) {
        const item = audioQueue.shift();
        sendAudioToGemini(item.data, item.sampleRate);
      }

      sendTextToGemini("Greet the customer and ask how you can help.");
      return;
    }

    if (response.error) {
      console.error("Gemini error:", JSON.stringify(response.error, null, 2));
      sendToClient({ type: "error", error: response.error });
      return;
    }

    if (response.serverContent?.inputTranscription?.text) {
      sendToClient({
        type: "user_transcript",
        text: response.serverContent.inputTranscription.text
      });
    }

    if (response.serverContent?.outputTranscription?.text) {
      sendToClient({
        type: "agent_transcript",
        text: response.serverContent.outputTranscription.text
      });
    }

    if (response.serverContent?.interrupted) {
      sendToClient({ type: "interrupted" });
    }

    if (response.usageMetadata) {
      sendToClient({
        type: "usage_metadata",
        usage: response.usageMetadata
      });
    }

    const parts = response.serverContent?.modelTurn?.parts || [];

    for (const part of parts) {
      if (part.inlineData?.data) {
        sendToClient({
          type: "audio",
          data: part.inlineData.data,
          mimeType: part.inlineData.mimeType || "audio/pcm;rate=24000"
        });
      }

      if (part.text) {
        sendToClient({
          type: "agent_text",
          text: part.text
        });
      }
    }

    if (response.toolCall?.functionCalls) {
      const functionResponses = [];

      for (const call of response.toolCall.functionCalls) {
        const result = await runTool(call.name, call.args || {});

        functionResponses.push({
          name: call.name,
          id: call.id,
          response: { result }
        });
      }

      geminiSocket.send(
        JSON.stringify({
          toolResponse: { functionResponses }
        })
      );
    }
  });

  geminiSocket.on("error", (err) => {
    console.error("Gemini socket error:", err);
    sendToClient({ type: "error", error: String(err.message || err) });
  });

  geminiSocket.on("close", (code, reason) => {
    console.log("Gemini socket closed:", code, reason.toString());
    endSessionWithCostSummary();

    if (clientSocket.readyState === WebSocket.OPEN) {
      clientSocket.close();
    }
  });

  clientSocket.on("close", () => {
    console.log("Frontend disconnected");
    endSessionWithCostSummary();

    if (geminiSocket.readyState === WebSocket.OPEN) {
      geminiSocket.close();
    }
  });

  clientSocket.on("error", (err) => {
    console.error("Frontend socket error:", err);
  });
});