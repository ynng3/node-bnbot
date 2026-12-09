const net = require('net');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

// PvPGN Bot 프로토콜 상수 (bnetd init_protocol.h: 0x03 = BOT)
const CLIENT_INITCONN_CLASS_BOT = 0x03;
const BOT_INIT_EOT = Buffer.from([0x04]); // "\004"

function loadConfig(configPath) {
  if (!fs.existsSync(configPath)) {
    throw new Error(`설정 파일을 찾을 수 없습니다: ${configPath}`);
  }

  const raw = fs.readFileSync(configPath, 'utf8');
  const config = {
    serverip: '127.0.0.1',
    serverport: 6112,
    username: '',
    password: '',
    channelDelayMs: 1500,
  };

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';') || trimmed.startsWith('[')) {
      continue;
    }
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex === -1) continue;

    const key = trimmed.slice(0, eqIndex).trim().toLowerCase();
    let value = trimmed.slice(eqIndex + 1).trim();

    // 따옴표로 감싸진 값 처리
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    if (key === 'serverip') config.serverip = value;
    else if (key === 'serverport') config.serverport = Number(value) || 6112;
    else if (key === 'username') config.username = value;
    else if (key === 'password') config.password = value;
    else if (key === 'channeldelayms') config.channelDelayMs = Number(value) || 1500;
  }

  if (!config.username || !config.password) {
    throw new Error('config.ini에 username과 password를 모두 설정해야 합니다.');
  }

  return config;
}

function loadChannels(channelsPath) {
  if (!fs.existsSync(channelsPath)) {
    throw new Error(`채널 목록 파일을 찾을 수 없습니다: ${channelsPath}`);
  }

  return fs
    .readFileSync(channelsPath, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && !line.startsWith(';'));
}

function loadBadWords(badWordPath) {
  if (!fs.existsSync(badWordPath)) {
    console.warn(`[BOT] badwords.txt 파일이 없어 빈 금칙어 목록으로 시작합니다: ${badWordPath}`);
    return [];
  }

  return fs
    .readFileSync(badWordPath, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && !line.startsWith(';'));
}

// 채팅 라인에서 발신자 username과 메시지 본문 추출
function parseChatLine(line, botUsername) {
  const clean = line.replace(/\r/g, '').trim();
  if (!clean) return null;

  let sender = null;
  let message = null;

  // PvPGN 프로토콜 형식
  // 예: 1005 TALK Alnori 0000 "ㅅㅂ"
  const pvpgnMatch = clean.match(
    /^1005\s+TALK\s+(\S+)\s+\S+\s+("(?:\\.|[^"\\])*")\s*$/
  );

  if (pvpgnMatch) {
    sender = pvpgnMatch[1];

    try {
      message = JSON.parse(pvpgnMatch[2]);
    } catch {
      message = pvpgnMatch[2].slice(1, -1);
    }
  }

  // 기존 텍스트 형식도 호환
  if (!sender) {
    let match = clean.match(/^<([^>\s]+)>\s*(.+)$/);

    if (!match && !/^(info|debug|warn|error|trace|bot|mod)\b/i.test(clean)) {
      match = clean.match(/^([A-Za-z0-9_\-\[\]]+):\s*(.+)$/);
    }

    if (match) {
      sender = match[1].trim();
      message = match[2];
    }
  }

  if (!sender || message === null || message === undefined) {
    return null;
  }

  if (sender.toLowerCase() === botUsername.toLowerCase()) {
    return null;
  }

  return { sender, message };
}

// "/where {username}" 응답에서 채널명 추출
function extractChannelName(outputText, targetUser) {
  const escapedUser = targetUser.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  const patterns = [
    new RegExp(`${escapedUser}\\s+is\\s+(?:currently\\s+)?in\\s+(?:private\\s+)?channel\\s+"([^"]+)"`, 'i'),
    new RegExp(`${escapedUser}\\s+is\\s+(?:currently\\s+)?in\\s+(?:private\\s+)?channel\\s+'([^']+)'`, 'i'),
    new RegExp(`${escapedUser}\\s+is\\s+(?:currently\\s+)?in\\s+(?:private\\s+)?channel\\s+([^\\r\\n]+)`, 'i'),
    new RegExp(`channel\\s+"([^"]+)"`, 'i'),
  ];

  for (const re of patterns) {
    const match = outputText.match(re);
    if (match && match[1]) {
      return match[1].trim();
    }
  }

  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function startBot() {
  const baseDir = __dirname;
  const config = loadConfig(path.join(baseDir, 'config.ini'));
  const channels = loadChannels(path.join(baseDir, 'channels.txt'));
  const badwords = loadBadWords(path.join(baseDir, 'badwords.txt'));

  let sentUsername = false;
  let sentPassword = false;
  let loginCompleted = false;
  let channelCycleStarted = false;
  let moderationEnabled = false;

  let textBuffer = '';
  let lineBuffer = '';
  let actionQueue = Promise.resolve();
  let pendingWhereResolver = null;
  let pendingWhereBuffer = '';

  const socket = new net.Socket();

  const sendLine = (msg) => {
    socket.write(`${msg}\r\n`);
  };

  // 금칙어 감지 -> /where {username} -> /join {channelname} -> /kick {username}
  const enqueueModerationAction = (targetUser, matchedWord) => {
    actionQueue = actionQueue
      .then(async () => {
        if (socket.destroyed) return;
        console.log(`\n[MOD] 금칙어("${matchedWord}") 감지 -> 대상 유저: ${targetUser}`);

        const channelName = await new Promise((resolve) => {
          pendingWhereBuffer = '';

          const timer = setTimeout(() => {
            if (pendingWhereResolver === resolve) {
              pendingWhereResolver = null;
              resolve(null);
            }
          }, 2500);

          pendingWhereResolver = (rawResponse) => {
            const found = extractChannelName(rawResponse, targetUser);
            if (found) {
              clearTimeout(timer);
              pendingWhereResolver = null;
              resolve(found);
            }
          };

          console.log(`[MOD] 명령 전송: /where ${targetUser}`);
          sendLine(`/where ${targetUser}`);
        });

        if (!channelName) {
          console.warn(`[MOD] "${targetUser}"의 채널을 확인하지 못해 /kick을 건너뜁니다.`);
          return;
        }

        if (socket.destroyed) return;
        console.log(`[MOD] 채널 이동: /join ${channelName}`);
        sendLine(`/join ${channelName}`);
        await sleep(config.channelDelayMs);

        if (socket.destroyed) return;
        console.log(`[MOD] 추방 실행: /kick ${targetUser}`);
        sendLine(`/kick ${targetUser}`);
        await sleep(500);
      })
      .catch((err) => {
        console.error('[MOD] 제재 시퀀스 오류:', err);
      });
  };

  const inspectChatAndModeration = (chunkStr) => {
    if (pendingWhereResolver) {
      pendingWhereBuffer += chunkStr;
      pendingWhereResolver(pendingWhereBuffer);
      if (pendingWhereBuffer.length > 4096) {
        pendingWhereBuffer = pendingWhereBuffer.slice(-2048);
      }
    }

    lineBuffer += chunkStr;
    const lines = lineBuffer.split(/\r?\n/);
    lineBuffer = lines.pop() ?? '';

    if (!moderationEnabled || badwords.length === 0) return;

    for (const line of lines) {
      const parsed = parseChatLine(line, config.username);
      if (!parsed) continue;

      const lowerMsg = parsed.message.toLowerCase();
      const matchedWord = badwords.find((word) => lowerMsg.includes(word.toLowerCase()));
      if (matchedWord) {
        enqueueModerationAction(parsed.sender, matchedWord);
      }
    }
  };

  const runChannelSequence = async () => {
    if (channelCycleStarted) return;
    channelCycleStarted = true;

    if (channels.length > 0) {
      console.log(`[BOT] 총 ${channels.length}개의 지정된 채널에 입장합니다.`);
      for (let i = 0; i < channels.length; i++) {
        if (socket.destroyed) break;
        const ch = channels[i];
        console.log(`[BOT] 채널 이동 (${i + 1}/${channels.length}): /join ${ch}`);
        sendLine(`/join ${ch}`);
        if (i < channels.length - 1) {
          await sleep(config.channelDelayMs);
        }
      }
      console.log(`[BOT] 총 ${channels.length}개의 지정된 채널에 입장 완료했습니다.`);
    }

    moderationEnabled = true;
    console.log(`[MOD] 금칙어 감시 활성화 (등록된 금칙어 ${badwords.length}개)`);
  };

  const inspectServerOutput = (chunkStr) => {
    textBuffer += chunkStr;
    const lowerAll = textBuffer.toLowerCase();

    // 1. 사용자명 프롬프트 감지 후 전송
    if (!sentUsername && /username\s*:/.test(lowerAll)) {
      sentUsername = true;
      console.log(`[BOT] 아이디 전송: ${config.username}`);
      sendLine(config.username);
    }

    // 2. 비밀번호 프롬프트 감지 후 전송
    if (sentUsername && !sentPassword && /password\s*:/.test(lowerAll)) {
      sentPassword = true;
      console.log('[BOT] 비밀번호 전송 완료');
      sendLine(config.password);
    }

    // 3. 로그인 완료 감지 (PvPGN 서버 버전/환영 메시지 또는 프롬프트 기준)
    if (
      sentPassword &&
      !loginCompleted &&
      (lowerAll.includes('logged in') ||
        lowerAll.includes('welcome to') ||
        lowerAll.includes('pvpgn') ||
        /\r?\n[^>]*>\s*$/.test(textBuffer))
    ) {
      loginCompleted = true;
      setTimeout(() => {
        runChannelSequence().catch((err) => {
          console.error('[BOT] 채널 이동 중 오류:', err);
        });
      }, 500);
    }

    // 버퍼가 과도하게 커지지 않도록 최근 일부만 유지
    if (textBuffer.length > 4096) {
      textBuffer = textBuffer.slice(-2048);
    }
  };

  socket.setKeepAlive(true);

  socket.connect(config.serverport, config.serverip, () => {
    console.log(`[BOT] ${config.serverip}:${config.serverport} 연결됨`);

    // bnetd BOT 클래스(0x03) -> "\004"(0x04)
    socket.write(Buffer.from([CLIENT_INITCONN_CLASS_BOT]));

    setTimeout(() => {
      if (!socket.destroyed) {
        socket.write(BOT_INIT_EOT);
      }
    }, 100);

    // 일부 환경에서 배너/프롬프트가 즉시 오지 않을 경우 줄바꿈으로 유도
    setTimeout(() => {
      if (!socket.destroyed && !sentUsername && textBuffer.length === 0) {
        sendLine('');
      }
    }, 800);
  });

  socket.on('data', (data) => {
    const str = data.toString('utf8');
    process.stdout.write(str);
    inspectServerOutput(str);
    inspectChatAndModeration(str);
  });

  socket.on('close', () => {
    console.log('\n[BOT] 서버와의 연결이 종료되었습니다.');
    process.exit(0);
  });

  socket.on('error', (err) => {
    console.error(`\n[BOT] 소켓 오류: ${err.message}`);
    process.exit(1);
  });

  // 콘솔에서 직접 명령어나 채팅을 입력해 전송할 수 있도록 지원
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  rl.on('line', (line) => {
    if (!socket.destroyed && line.length > 0) {
      sendLine(line);
    }
  });
}

startBot();