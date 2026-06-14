import "dotenv/config";
import { WebSocket } from "ws";

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const MODEL = "gemini-3.1-flash-live-preview"; // Let's test if this is valid

const GEMINI_WS_URL =
  `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${GEMINI_API_KEY}`;

const geminiSocket = new WebSocket(GEMINI_WS_URL);

geminiSocket.on("open", () => {
  console.log("Connected");
  geminiSocket.send(JSON.stringify({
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
        parts: [{ text: "You are a bot" }]
      },
      tools: [{
        functionDeclarations: [{
          name: "test",
          description: "A test tool"
        }]
      }]
    }
  }));
});

geminiSocket.on("message", (data) => {
  console.log("Message:", data.toString());
});

geminiSocket.on("close", (code, reason) => {
  console.log(`Closed with code ${code} and reason: ${reason.toString()}`);
});

geminiSocket.on("error", (err) => {
  console.error("Error:", err);
});
