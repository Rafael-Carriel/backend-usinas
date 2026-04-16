import express from "express";
import cors from "cors";
import dotenv from "dotenv";

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const BASE_URL = process.env.ALAMO_BASE_URL;
const USER = process.env.ALAMO_USER;
const PASSWORD = process.env.ALAMO_PASSWORD;
const CSRF = process.env.ALAMO_CSRF_TOKEN;
const VERSION = process.env.ALAMO_VERSION || "1.9.60";

const USINAS = [
  { screenName: "pch_itaguacu", nome: "Itaguaçu", tipo: "PCH" },
  { screenName: "cgh_cristalino", nome: "Cristalino", tipo: "CGH" },
  { screenName: "pch_lajeado", nome: "Lajeado", tipo: "PCH" },
  { screenName: "cgh_corrego", nome: "Córrego", tipo: "CGH" },
  { screenName: "cgh_chapadao", nome: "Chapadão", tipo: "CGH" },
  { screenName: "pch_invernadinha", nome: "Invernadinha", tipo: "PCH" }
];

// Cache do token para evitar login toda hora
let cachedToken = null;
let cachedLoginAt = 0;
const TOKEN_CACHE_MS = 5 * 60 * 1000; // 5 minutos

function getBaseHeaders(refererScreen = "pch_lajeado", csrfToken = CSRF) {
  return {
    "Accept": "*/*",
    "Accept-Language": "en-US,en;q=0.9,pt;q=0.8",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
    "Content-Type": "application/x-www-form-urlencoded",
    "Pragma": "no-cache",
    "Referer": `${BASE_URL}/App.html?page=user-application&screen=${refererScreen}`,
    "X-Csrf-Token": csrfToken,
    "User-Agent": "Mozilla/5.0"
  };
}

function isAuthError(error) {
  const message = String(error?.message || "").toLowerCase();
  return (
    message.includes("invalid token") ||
    message.includes("disconnected") ||
    message.includes("401")
  );
}

async function loginAlamo() {
  const body = new URLSearchParams({
    persistent: "true",
    id: "",
    code: "",
    version: VERSION,
    user: USER,
    password: PASSWORD
  });

  const response = await fetch(`${BASE_URL}/api/login`, {
    method: "POST",
    headers: {
      ...getBaseHeaders("login", CSRF),
      "Origin": BASE_URL,
      "Referer": `${BASE_URL}/App.html?page=login`
    },
    body
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Falha no login: ${response.status} - ${text}`);
  }

  const data = await response.json();

  if (!data?.Token) {
    throw new Error("Login sem token retornado.");
  }

  cachedToken = data.Token;
  cachedLoginAt = Date.now();

  console.log("Login realizado com sucesso.");

  return data.Token;
}

async function getToken(forceRefresh = false) {
  const tokenAindaValido =
    cachedToken && (Date.now() - cachedLoginAt < TOKEN_CACHE_MS);

  if (!forceRefresh && tokenAindaValido) {
    return cachedToken;
  }

  return await loginAlamo();
}

async function fetchScreen(screenName, loginToken) {
  const response = await fetch(`${BASE_URL}/api/screen/${screenName}`, {
    method: "GET",
    headers: getBaseHeaders("grupoklmp", loginToken)
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Erro ao buscar screen ${screenName}: ${response.status} - ${text}`);
  }

  return await response.json();
}

async function fetchTags(screenName, loginToken, timeLastRequest = "0") {
  const response = await fetch(
    `${BASE_URL}/api/tags?screenName=${encodeURIComponent(screenName)}&timeLastRequest=${encodeURIComponent(timeLastRequest)}`,
    {
      method: "GET",
      headers: getBaseHeaders(screenName, loginToken)
    }
  );

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Erro ao buscar tags ${screenName}: ${response.status} - ${text}`);
  }

  return await response.json();
}

function parseTagPath(tagPath) {
  if (!tagPath || typeof tagPath !== "string") {
    return { tagName: null, divisor: 1 };
  }

  const tagMatch = tagPath.match(/ValueOf\("([^"]+)"\)/);
  const tagName = tagMatch ? tagMatch[1] : null;

  const divisorMatch = tagPath.match(/\/\s*(\d+(?:\.\d+)?)/);
  const divisor = divisorMatch ? Number(divisorMatch[1]) : 1;

  return { tagName, divisor };
}

function buildDashboard(screen, tagsData) {
  const tagMap = new Map();

  for (const tag of tagsData.tags || []) {
    tagMap.set(tag.p, tag);
  }

  const cards = (screen.controls || [])
    .filter(control => control.type === "display")
    .map(control => {
      const { tagName, divisor } = parseTagPath(control.tagPath);
      const tag = tagName ? tagMap.get(tagName) : null;
      const rawValue = tag?.v ?? null;

      let value = null;
      if (typeof rawValue === "number") {
        value = divisor !== 0 ? rawValue / divisor : rawValue;
      }

      return {
        id: control.name,
        titulo: control.title,
        subtitulo: control.subtitle,
        valor: value,
        valorBruto: rawValue,
        unidade: control.suffix || "",
        cor: control.color || "#004A78",
        decimals: control.decimals ?? 2,
        tag: tagName,
        qualidade: tag?.q ?? null,
        timestampTag: tag?.t ?? null,
        imageDefault: control.imageDefault || null
      };
    });

  return {
    usina: screen.title,
    subtitulo: screen.subtitle,
    tela: screen.name,
    atualizadoEm: new Date().toISOString(),
    serverTime: tagsData.time || null,
    dados: cards
  };
}

async function getUsinaDashboard(screenName, token) {
  const screen = await fetchScreen(screenName, token);
  const tags = await fetchTags(screenName, token, "0");
  return buildDashboard(screen, tags);
}

// Usa o token atual; se der erro de auth, reloga UMA vez só
async function getUsinaDashboardSafe(screenName) {
  let token = await getToken(false);

  try {
    return await getUsinaDashboard(screenName, token);
  } catch (error) {
    if (!isAuthError(error)) {
      throw error;
    }

    console.log(`Token caiu ao buscar ${screenName}. Refazendo login uma vez...`);

    token = await getToken(true);
    return await getUsinaDashboard(screenName, token);
  }
}

app.get("/health", async (req, res) => {
  try {
    const token = await getToken(false);
    res.json({
      ok: true,
      tokenRecebido: !!token,
      cachedLoginAt
    });
  } catch (error) {
    res.status(500).json({
      ok: false,
      error: error.message
    });
  }
});

app.get("/api/usinas", (req, res) => {
  res.json(USINAS);
});

app.get("/api/raw/screen/:screenName", async (req, res) => {
  try {
    let token = await getToken(false);

    try {
      const screen = await fetchScreen(req.params.screenName, token);
      return res.json(screen);
    } catch (error) {
      if (!isAuthError(error)) throw error;

      token = await getToken(true);
      const screen = await fetchScreen(req.params.screenName, token);
      return res.json(screen);
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/raw/tags/:screenName", async (req, res) => {
  try {
    const timeLastRequest = req.query.timeLastRequest || "0";
    let token = await getToken(false);

    try {
      const tags = await fetchTags(req.params.screenName, token, timeLastRequest);
      return res.json(tags);
    } catch (error) {
      if (!isAuthError(error)) throw error;

      token = await getToken(true);
      const tags = await fetchTags(req.params.screenName, token, timeLastRequest);
      return res.json(tags);
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/dashboard/:screenName", async (req, res) => {
  try {
    const dashboard = await getUsinaDashboardSafe(req.params.screenName);
    res.json(dashboard);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/dashboard-all", async (req, res) => {
  try {
    const resultados = [];

    // Garante que já exista token antes de entrar no loop
    await getToken(false);

    for (const usina of USINAS) {
      try {
        const dashboard = await getUsinaDashboardSafe(usina.screenName);

        resultados.push({
          ...usina,
          dashboard
        });
      } catch (error) {
        resultados.push({
          ...usina,
          erro: error.message
        });
      }
    }

    res.json({
      atualizadoEm: new Date().toISOString(),
      usinas: resultados
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.listen(process.env.PORT || 3000, "0.0.0.0", () => {
  console.log("Servidor rodando");
});