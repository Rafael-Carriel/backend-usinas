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

/*
 * Cache do token para evitar fazer login em todas as requisições.
 */
let cachedToken = null;
let cachedLoginAt = 0;

const TOKEN_CACHE_MS = 5 * 60 * 1000;

/*
 * Cabeçalhos enviados ao Alamo.
 */
function getBaseHeaders(
  refererScreen = "pch_lajeado",
  csrfToken = CSRF
) {
  return {
    Accept: "*/*",
    "Accept-Language": "en-US,en;q=0.9,pt;q=0.8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "Content-Type": "application/x-www-form-urlencoded",
    Pragma: "no-cache",
    Referer:
      `${BASE_URL}/App.html?page=user-application&screen=${refererScreen}`,
    "X-Csrf-Token": csrfToken,
    "User-Agent": "Mozilla/5.0"
  };
}

/*
 * Verifica se o erro provavelmente foi causado por token expirado.
 */
function isAuthError(error) {
  const message = String(error?.message || "").toLowerCase();

  return (
    message.includes("invalid token") ||
    message.includes("disconnected") ||
    message.includes("401")
  );
}

/*
 * Faz login no Alamo e salva o token em memória.
 */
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
      Origin: BASE_URL,
      Referer: `${BASE_URL}/App.html?page=login`
    },
    body
  });

  if (!response.ok) {
    const text = await response.text();

    throw new Error(
      `Falha no login: ${response.status} - ${text}`
    );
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

/*
 * Reutiliza o token enquanto ele estiver dentro do tempo do cache.
 */
async function getToken(forceRefresh = false) {
  const tokenAindaValido =
    cachedToken &&
    Date.now() - cachedLoginAt < TOKEN_CACHE_MS;

  if (!forceRefresh && tokenAindaValido) {
    return cachedToken;
  }

  return loginAlamo();
}

/*
 * Busca a configuração da tela da usina.
 */
async function fetchScreen(screenName, loginToken) {
  const response = await fetch(
    `${BASE_URL}/api/screen/${screenName}`,
    {
      method: "GET",
      headers: getBaseHeaders("grupoklmp", loginToken)
    }
  );

  if (!response.ok) {
    const text = await response.text();

    throw new Error(
      `Erro ao buscar screen ${screenName}: ` +
      `${response.status} - ${text}`
    );
  }

  return response.json();
}

/*
 * Busca os valores atuais das tags da usina.
 */
async function fetchTags(
  screenName,
  loginToken,
  timeLastRequest = "0"
) {
  const url =
    `${BASE_URL}/api/tags` +
    `?screenName=${encodeURIComponent(screenName)}` +
    `&timeLastRequest=${encodeURIComponent(timeLastRequest)}`;

  const response = await fetch(url, {
    method: "GET",
    headers: getBaseHeaders(screenName, loginToken)
  });

  if (!response.ok) {
    const text = await response.text();

    throw new Error(
      `Erro ao buscar tags ${screenName}: ` +
      `${response.status} - ${text}`
    );
  }

  return response.json();
}

/*
 * Converte um valor para número.
 *
 * Aceita:
 * 1476
 * "1476"
 * 1476.5
 *
 * Retorna null quando não é um número válido.
 */
function toFiniteNumber(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value === "string" && value.trim() !== "") {
    const converted = Number(value);

    return Number.isFinite(converted)
      ? converted
      : null;
  }

  return null;
}

/*
 * Interpreta a fórmula configurada no tagPath.
 *
 * Exemplos suportados:
 *
 * ValueOf("TAG")
 *
 * ValueOf("TAG") / 1000
 *
 * (ValueOf("UG1") + ValueOf("UG2")) / 1000
 *
 * Também suporta:
 * soma, subtração, multiplicação, divisão e parênteses.
 */
function evaluateTagPath(tagPath, tagMap) {
  if (!tagPath || typeof tagPath !== "string") {
    return {
      value: null,
      tagNames: [],
      resolvedTags: [],
      rawValues: [],
      error: "tagPath vazio ou inválido."
    };
  }

  /*
   * Algumas fórmulas começam com "=".
   *
   * Exemplo:
   * =(ValueOf("UG1") + ValueOf("UG2"))/1000
   *
   * Removemos o "=" antes de calcular.
   */
  let expression = tagPath
    .trim()
    .replace(/^=\s*/, "");

  const tagNames = [];
  const resolvedTags = [];
  const rawValues = [];
  const missingTags = [];
  const invalidTags = [];

  /*
   * Localiza todas as chamadas ValueOf("...").
   *
   * Antes, o seu código localizava somente a primeira.
   */
  expression = expression.replace(
    /ValueOf\(\s*["']([^"']+)["']\s*\)/g,
    (completeMatch, tagName) => {
      const tagData = tagMap.get(tagName);
      const numericValue = toFiniteNumber(tagData?.v);

      tagNames.push(tagName);
      resolvedTags.push({
        tagName,
        tagData
      });

      rawValues.push(numericValue);

      if (!tagData) {
        missingTags.push(tagName);
        return "NaN";
      }

      if (numericValue === null) {
        invalidTags.push(tagName);
        return "NaN";
      }

      /*
       * Substitui:
       *
       * ValueOf("UG1")
       *
       * por:
       *
       * (1476)
       */
      return `(${numericValue})`;
    }
  );

  if (tagNames.length === 0) {
    return {
      value: null,
      tagNames,
      resolvedTags,
      rawValues,
      error: `Nenhuma tag encontrada em: ${tagPath}`
    };
  }

  if (missingTags.length > 0) {
    return {
      value: null,
      tagNames,
      resolvedTags,
      rawValues,
      error:
        `Tags não encontradas: ${missingTags.join(", ")}`
    };
  }

  if (invalidTags.length > 0) {
    return {
      value: null,
      tagNames,
      resolvedTags,
      rawValues,
      error:
        `Tags sem valor numérico: ${invalidTags.join(", ")}`
    };
  }

  /*
   * Segurança:
   *
   * Depois de substituir as tags pelos números, permitimos somente:
   *
   * números
   * espaços
   * +
   * -
   * *
   * /
   * parênteses
   * ponto decimal
   *
   * Isso impede que um texto arbitrário seja executado.
   */
  const isSafeExpression =
    /^[0-9eE+\-*/().\s]+$/.test(expression);

  if (!isSafeExpression) {
    return {
      value: null,
      tagNames,
      resolvedTags,
      rawValues,
      error:
        `Expressão não suportada: ${tagPath}`
    };
  }

  try {
    /*
     * Neste ponto, a expressão contém somente números e
     * operadores matemáticos permitidos.
     *
     * Exemplo:
     * ((1476) + (1634)) / 1000
     */
    const value = Function(
      `"use strict"; return (${expression});`
    )();

    if (!Number.isFinite(value)) {
      return {
        value: null,
        tagNames,
        resolvedTags,
        rawValues,
        error:
          `A expressão gerou resultado inválido: ${expression}`
      };
    }

    return {
      value,
      tagNames,
      resolvedTags,
      rawValues,
      expression,
      error: null
    };
  } catch (error) {
    return {
      value: null,
      tagNames,
      resolvedTags,
      rawValues,
      expression,
      error:
        `Erro ao calcular "${tagPath}": ${error.message}`
    };
  }
}

/*
 * Monta a resposta simplificada usada pelo Flutter.
 */
function buildDashboard(screen, tagsData) {
  const tagMap = new Map();

  /*
   * Cria uma tabela em memória:
   *
   * nome da tag -> dados da tag
   */
  for (const tag of tagsData.tags || []) {
    tagMap.set(tag.p, tag);
  }

  const cards = (screen.controls || [])
    .filter(control => control.type === "display")
    .map(control => {
      const evaluation = evaluateTagPath(
        control.tagPath,
        tagMap
      );

      /*
       * Se uma fórmula não puder ser calculada,
       * o erro aparecerá no console do backend.
       *
       * Os demais cartões continuarão funcionando.
       */
      if (evaluation.error) {
        console.warn(
          `[${screen.name}] Erro no controle ` +
          `${control.name}: ${evaluation.error}`
        );
      }

      /*
       * Para uma tag:
       * valorBruto = 1476
       *
       * Para duas tags:
       * valorBruto = [1476, 1634]
       */
      let rawValue = null;

      if (evaluation.rawValues.length === 1) {
        rawValue = evaluation.rawValues[0];
      } else if (evaluation.rawValues.length > 1) {
        rawValue = evaluation.rawValues;
      }

      /*
       * Para cartões com várias tags, usamos o timestamp
       * mais antigo.
       *
       * Assim, se uma das UGs estiver desatualizada,
       * a Central também aparecerá como desatualizada.
       */
      const timestamps = evaluation.resolvedTags
        .map(item => toFiniteNumber(item.tagData?.t))
        .filter(timestamp => timestamp !== null);

      const timestampTag =
        timestamps.length > 0
          ? Math.min(...timestamps)
          : null;

      /*
       * O frontend atual não utiliza a qualidade,
       * mas mantemos o campo para compatibilidade.
       */
      const qualities = evaluation.resolvedTags
        .map(item => item.tagData?.q)
        .filter(
          quality =>
            quality !== null &&
            quality !== undefined
        );

      const qualidade =
        qualities.length > 0
          ? qualities[0]
          : null;

      /*
       * Log temporário para você conferir o cálculo.
       *
       * No Cristalino, deve mostrar algo semelhante a:
       *
       * rawValues: [1476, 1634]
       * value: 3.11
       */
      console.log({
        usina: screen.name,
        controle: control.name,
        titulo: control.title,
        tagPath: control.tagPath,
        tagsEncontradas: evaluation.tagNames,
        valoresBrutos: evaluation.rawValues,
        expressaoCalculada: evaluation.expression,
        valorFinal: evaluation.value,
        erro: evaluation.error
      });

      return {
        id: control.name,
        titulo: control.title,
        subtitulo: control.subtitle,

        valor: evaluation.value,
        valorBruto: rawValue,

        unidade: control.suffix || "",
        cor: control.color || "#004A78",
        decimals: control.decimals ?? 2,

        /*
         * "tag" continua existindo para cartões
         * que possuem somente uma tag.
         */
        tag:
          evaluation.tagNames.length === 1
            ? evaluation.tagNames[0]
            : null,

        /*
         * "tags" contém todas as tags usadas.
         *
         * No Cristalino:
         * [tag da UG1, tag da UG2]
         */
        tags: evaluation.tagNames,

        qualidade,
        timestampTag,

        erroCalculo: evaluation.error,

        imageDefault:
          control.imageDefault || null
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

/*
 * Busca a configuração e os valores da usina,
 * depois monta o dashboard.
 */
async function getUsinaDashboard(screenName, token) {
  const screen = await fetchScreen(screenName, token);
  const tags = await fetchTags(
    screenName,
    token,
    "0"
  );

  return buildDashboard(screen, tags);
}

/*
 * Usa o token atual.
 *
 * Se acontecer um erro de autenticação,
 * faz login novamente uma única vez.
 */
async function getUsinaDashboardSafe(screenName) {
  let token = await getToken(false);

  try {
    return await getUsinaDashboard(
      screenName,
      token
    );
  } catch (error) {
    if (!isAuthError(error)) {
      throw error;
    }

    console.log(
      `Token caiu ao buscar ${screenName}. ` +
      "Refazendo login uma vez..."
    );

    token = await getToken(true);

    return getUsinaDashboard(
      screenName,
      token
    );
  }
}

/*
 * Verifica se o servidor e o login estão funcionando.
 */
app.get("/health", async (req, res) => {
  try {
    const token = await getToken(false);

    res.json({
      ok: true,
      tokenRecebido: Boolean(token),
      cachedLoginAt
    });
  } catch (error) {
    res.status(500).json({
      ok: false,
      error: error.message
    });
  }
});

/*
 * Retorna a lista das usinas configuradas.
 */
app.get("/api/usinas", (req, res) => {
  res.json(USINAS);
});

/*
 * Retorna a configuração bruta da tela no Alamo.
 */
app.get(
  "/api/raw/screen/:screenName",
  async (req, res) => {
    try {
      let token = await getToken(false);

      try {
        const screen = await fetchScreen(
          req.params.screenName,
          token
        );

        return res.json(screen);
      } catch (error) {
        if (!isAuthError(error)) {
          throw error;
        }

        token = await getToken(true);

        const screen = await fetchScreen(
          req.params.screenName,
          token
        );

        return res.json(screen);
      }
    } catch (error) {
      res.status(500).json({
        error: error.message
      });
    }
  }
);

/*
 * Retorna os valores brutos das tags no Alamo.
 */
app.get(
  "/api/raw/tags/:screenName",
  async (req, res) => {
    try {
      const timeLastRequest =
        req.query.timeLastRequest || "0";

      let token = await getToken(false);

      try {
        const tags = await fetchTags(
          req.params.screenName,
          token,
          timeLastRequest
        );

        return res.json(tags);
      } catch (error) {
        if (!isAuthError(error)) {
          throw error;
        }

        token = await getToken(true);

        const tags = await fetchTags(
          req.params.screenName,
          token,
          timeLastRequest
        );

        return res.json(tags);
      }
    } catch (error) {
      res.status(500).json({
        error: error.message
      });
    }
  }
);

/*
 * Retorna o dashboard processado de uma usina.
 */
app.get(
  "/api/dashboard/:screenName",
  async (req, res) => {
    try {
      const dashboard =
        await getUsinaDashboardSafe(
          req.params.screenName
        );

      res.json(dashboard);
    } catch (error) {
      res.status(500).json({
        error: error.message
      });
    }
  }
);

/*
 * Retorna o dashboard de todas as usinas.
 */
app.get("/api/dashboard-all", async (req, res) => {
  try {
    const resultados = [];

    /*
     * Garante que exista um token antes de iniciar.
     */
    await getToken(false);

    for (const usina of USINAS) {
      try {
        const dashboard =
          await getUsinaDashboardSafe(
            usina.screenName
          );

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
    res.status(500).json({
      error: error.message
    });
  }
});

/*
 * Inicia o servidor.
 */
app.listen(PORT, "0.0.0.0", () => {
  console.log(
    `Servidor rodando na porta ${PORT}`
  );
});