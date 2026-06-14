window.onerror = function(message, source, lineno, colno, error) {
  console.error("Global JS Error:", message, "at", source, ":", lineno);
  appendMessage("system", `🔴 Script Error: ${message} (Line ${lineno})`);
  return false;
};

window.addEventListener("unhandledrejection", function(event) {
  console.error("Unhandled rejection:", event.reason);
  appendMessage("system", `🔴 Promise Rejection: ${event.reason}`);
});

let socket = null;
let audioContext = null;
let mediaStream = null;
let processor = null;
let source = null;
let silentGain = null;
let nextPlayTime = 0;
let isStarted = false;
let startedAt = null;
let timerInterval = null;
let lastAgentBubble = null;

// UI Elements
const statusDot = document.getElementById("statusDot");
const statusText = document.getElementById("statusText");
const chatBody = document.getElementById("chatBody");
const startStopBtn = document.getElementById("startStopBtn");
const chatForm = document.getElementById("chatForm");
const textInput = document.getElementById("textInput");
const sendBtn = document.getElementById("sendBtn");
const sessionDuration = document.getElementById("sessionDuration");
const sessionCost = document.getElementById("sessionCost");
const ticketList = document.getElementById("ticketList");

function appendMessage(role, text) {
  if (!text || text.trim() === "") return;

  if (role === "system") {
    const div = document.createElement("div");
    div.className = "system-notification";
    div.textContent = text;
    chatBody.appendChild(div);
    lastAgentBubble = null;
    chatBody.scrollTop = chatBody.scrollHeight;
    return;
  }

  // If the agent is talking and we already have an active agent bubble, append text to it
  if (role === "agent" && lastAgentBubble) {
    lastAgentBubble.textContent += text;
    chatBody.scrollTop = chatBody.scrollHeight;
    return;
  }

  // Create new message bubble
  const wrapper = document.createElement("div");
  wrapper.className = `message-wrapper ${role}`;

  const bubble = document.createElement("div");
  bubble.className = "message-bubble";
  bubble.textContent = text;

  const meta = document.createElement("div");
  meta.className = "message-meta";
  meta.textContent = role === "user" ? "You" : "Maya";

  wrapper.appendChild(bubble);
  wrapper.appendChild(meta);
  chatBody.appendChild(wrapper);

  if (role === "agent") {
    lastAgentBubble = bubble;
  } else {
    lastAgentBubble = null;
  }

  chatBody.scrollTop = chatBody.scrollHeight;
}

function formatMoney(value) {
  return "$" + Number(value).toFixed(8);
}

function startTimer() {
  startedAt = Date.now();
  timerInterval = setInterval(() => {
    const seconds = Math.floor((Date.now() - startedAt) / 1000);
    sessionDuration.textContent = `${seconds}s`;
  }, 1000);
}

function stopTimer() {
  if (timerInterval) clearInterval(timerInterval);
  timerInterval = null;
}

function floatTo16BitPCM(float32Array) {
  const buffer = new ArrayBuffer(float32Array.length * 2);
  const view = new DataView(buffer);

  for (let i = 0; i < float32Array.length; i++) {
    const sample = Math.max(-1, Math.min(1, float32Array[i]));
    view.setInt16(i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }

  return buffer;
}

function arrayBufferToBase64(buffer) {
  let binary = "";
  const bytes = new Uint8Array(buffer);

  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }

  return btoa(binary);
}

function base64ToArrayBuffer(base64) {
  const binary = atob(base64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);

  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }

  return buffer;
}

function getRateFromMime(mimeType) {
  const match = /rate=(\d+)/.exec(mimeType || "");
  return match ? Number(match[1]) : 24000;
}

function playPcm(base64Audio, mimeType) {
  if (!audioContext) return;
  if (!base64Audio || base64Audio.length < 20) return;

  const outputRate = getRateFromMime(mimeType);
  const pcmBuffer = base64ToArrayBuffer(base64Audio);
  const pcm16 = new Int16Array(pcmBuffer);

  const audioBuffer = audioContext.createBuffer(1, pcm16.length, outputRate);
  const channel = audioBuffer.getChannelData(0);

  for (let i = 0; i < pcm16.length; i++) {
    channel[i] = pcm16[i] / 32768;
  }

  const src = audioContext.createBufferSource();
  src.buffer = audioBuffer;
  src.connect(audioContext.destination);

  const now = audioContext.currentTime;

  if (nextPlayTime < now + 0.03) {
    nextPlayTime = now + 0.03;
  }

  src.start(nextPlayTime);
  nextPlayTime += audioBuffer.duration;
}

function addTicketToUI(ticket) {
  // Clear empty placeholder if exists
  const emptyPlaceholder = ticketList.querySelector(".ticket-empty");
  if (emptyPlaceholder) {
    emptyPlaceholder.remove();
  }

  const card = document.createElement("div");
  card.className = "ticket-card";

  const header = document.createElement("div");
  card.className = "ticket-card";

  card.innerHTML = `
    <div class="ticket-card-header">
      <span class="ticket-id">${ticket.ticket_id}</span>
      <span class="ticket-priority ${ticket.priority}">${ticket.priority}</span>
    </div>
    <div class="ticket-summary">${ticket.issue_summary}</div>
  `;

  ticketList.insertBefore(card, ticketList.firstChild);
}

async function start() {
  if (isStarted) return;

  isStarted = true;
  nextPlayTime = 0;
  lastAgentBubble = null;

  // Update Status UI
  statusDot.className = "status-dot connecting";
  statusText.textContent = "Connecting...";
  startStopBtn.className = "mic-btn active";
  startStopBtn.innerHTML = `<i class="fa-solid fa-circle-stop"></i>`;

  const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const wsHost = window.location.hostname || "127.0.0.1";
  const wsPort = "3001";
  const wsUrl = `${wsProtocol}//${wsHost}:${wsPort}`;
  
  console.log("Attempting connection to:", wsUrl);
  socket = new WebSocket(wsUrl);

  socket.onopen = () => {
    console.log("WebSocket connected successfully.");
    statusDot.className = "status-dot connected";
    statusText.textContent = "Connected";
    textInput.disabled = false;
    sendBtn.disabled = false;
    appendMessage("system", "Connected to Maya. Start speaking or type your message.");
  };

  socket.onerror = (err) => {
    console.error("WebSocket network error:", err);
    appendMessage("system", `❌ Connection failed. Make sure the backend server is running on port ${wsPort}.`);
  };

  socket.onmessage = (event) => {
    const msg = JSON.parse(event.data);

    if (msg.type === "audio") {
      playPcm(msg.data, msg.mimeType);
    }

    if (msg.type === "user_transcript") {
      appendMessage("user", msg.text);
    }

    if (msg.type === "agent_transcript") {
      appendMessage("agent", msg.text);
    }

    if (msg.type === "ticket_created") {
      addTicketToUI(msg.ticket);
      appendMessage("system", `🔧 Support ticket created successfully: ${msg.ticket.ticket_id}`);
    }

    if (msg.type === "interrupted") {
      nextPlayTime = audioContext ? audioContext.currentTime : 0;
      appendMessage("system", "Maya was interrupted");
      lastAgentBubble = null;
    }

    if (msg.type === "error") {
      appendMessage("system", "Error: " + JSON.stringify(msg.error));
    }

    if (msg.type === "usage_metadata") {
      console.log("Usage metadata:", msg.usage);
    }

    if (msg.type === "session_summary") {
      sessionDuration.textContent = `${msg.durationSeconds}s`;
      sessionCost.textContent = formatMoney(msg.totalCost);
      
      appendMessage("system", "Session summary received.");
      appendMessage("system", `⏱️ Talk time: ${msg.durationSeconds}s`);
      appendMessage("system", `💸 Estimated total cost: ${formatMoney(msg.totalCost)}`);
    }
  };

  socket.onclose = (event) => {
    console.log("WebSocket connection closed:", event);
    appendMessage("system", "Connection closed.");
    stopTimer();
    resetUI();
  };

  try {
    audioContext = new AudioContext({ latencyHint: "interactive" });

    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      }
    });

    console.log("Browser audio sample rate: " + audioContext.sampleRate);

    source = audioContext.createMediaStreamSource(mediaStream);
    processor = audioContext.createScriptProcessor(2048, 1, 1);

    processor.onaudioprocess = (event) => {
      if (!socket || socket.readyState !== WebSocket.OPEN) return;

      const input = event.inputBuffer.getChannelData(0);
      const pcm = floatTo16BitPCM(input);
      const base64 = arrayBufferToBase64(pcm);

      socket.send(
        JSON.stringify({
          type: "audio",
          data: base64,
          sampleRate: audioContext.sampleRate
        })
      );
    };

    silentGain = audioContext.createGain();
    silentGain.gain.value = 0;

    source.connect(processor);
    processor.connect(silentGain);
    silentGain.connect(audioContext.destination);

    startTimer();
  } catch (err) {
    console.error("Audio initialization failed:", err);
    appendMessage("system", "Microphone access denied or audio initialization failed.");
  }
}

function stop() {
  stopTimer();

  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: "stop_session" }));
  }

  if (processor) processor.disconnect();
  if (source) source.disconnect();
  if (silentGain) silentGain.disconnect();

  if (mediaStream) {
    mediaStream.getTracks().forEach((track) => track.stop());
  }

  setTimeout(() => {
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
      socket.close();
    }
    if (audioContext && audioContext.state !== "closed") audioContext.close();

    socket = null;
    audioContext = null;
    mediaStream = null;
    processor = null;
    source = null;
    silentGain = null;
    nextPlayTime = 0;
    
    resetUI();
  }, 500);
}

function resetUI() {
  isStarted = false;
  statusDot.className = "status-dot";
  statusText.textContent = "Disconnected";
  startStopBtn.className = "mic-btn";
  startStopBtn.innerHTML = `<i class="fa-solid fa-microphone"></i>`;
  textInput.disabled = true;
  sendBtn.disabled = true;
  textInput.value = "";
  lastAgentBubble = null;
}

// Start / Stop Toggle Event
startStopBtn.onclick = () => {
  if (isStarted) {
    stop();
  } else {
    start();
  }
};

// Handle Text input submission
chatForm.onsubmit = (event) => {
  event.preventDefault();
  const text = textInput.value.trim();
  if (!text) return;

  if (socket && socket.readyState === WebSocket.OPEN) {
    // Render user text bubble immediately
    appendMessage("user", text);
    
    // Clear agent bubble context so they reply in a new bubble
    lastAgentBubble = null;

    // Send via socket
    socket.send(
      JSON.stringify({
        type: "text",
        text: text
      })
    );

    textInput.value = "";
  }
};