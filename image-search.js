import { MUNICIPALITY_CONFIG } from "./src/config/municipalities.js";

// 「撮影する」（カメラ）と「写真を選ぶ」（保存済みの写真）の2つの入力
const fileInputs = ["camera-input", "photo-input"]
  .map((id) => document.getElementById(id))
  .filter(Boolean);
/*
 * 端末に合わせて写真のボタンを出し分ける。
 * - Android：カメラ指定がないと写真の選択画面しか開かないため「撮影する」「写真を選ぶ」の2つ
 * - iPhone・iPad：「写真を選ぶ」の画面で「写真を撮る／フォトライブラリ」を選べるため1つ
 * - パソコン：カメラ指定が効かず、どちらもファイル選択になるため1つ
 */
function setupPhotoButtons() {
  const container = document.getElementById("photo-buttons");
  const cameraButton = document.getElementById("camera-button");
  const photoButton = document.getElementById("photo-button");
  const photoLabel = document.getElementById("photo-button-label");
  if (!container || !cameraButton || !photoButton || !photoLabel) return;

  const userAgent = navigator.userAgent || "";
  const isAndroid = /Android/i.test(userAgent);
  // iPadOS は「Mac」と名乗るため、タッチ操作できるかどうかでも判定する
  const isIOS =
    /iPhone|iPad|iPod/i.test(userAgent) ||
    (/Macintosh/i.test(userAgent) && navigator.maxTouchPoints > 1);

  if (isAndroid) return;

  cameraButton.hidden = true;
  container.classList.add("is-single");
  photoButton.classList.remove("photo-btn-secondary");
  photoLabel.textContent = isIOS ? "撮影・写真を選ぶ" : "写真を選ぶ";
}

setupPhotoButtons();

const statusElement = document.getElementById("ai-photo-status");
const resultsElement = document.getElementById("ai-photo-results");
const searchResult = document.getElementById("search-result");
const standardResults = searchResult?.querySelector(".individual-comparison");
const itemSearch = document.getElementById("item-search");
const searchButton = document.getElementById("search-button");

let selectingCandidate = false;
let loadingTimer = null;
let loadingMessageTimer = null;

const LOADING_MESSAGES = [
  "AIが写真の品目を解析中...（数秒かかります）",
  "自治体の分別ルールを照合しています...",
];

function clearLoadingTimers() {
  if (loadingTimer !== null) {
    clearTimeout(loadingTimer);
    loadingTimer = null;
  }

  if (loadingMessageTimer !== null) {
    clearInterval(loadingMessageTimer);
    loadingMessageTimer = null;
  }
}

function setStatus(message) {
  statusElement?.classList.remove("is-loading");
  statusElement?.removeAttribute("aria-busy");

  if (statusElement) {
    statusElement.textContent = message;
  }
}

function setLoadingStatus(message) {
  if (!statusElement) return;

  statusElement.replaceChildren();

  const spinner = document.createElement("span");
  spinner.className = "ai-photo-spinner";
  spinner.setAttribute("aria-hidden", "true");

  const text = document.createElement("span");
  text.className = "ai-photo-status-text";
  text.textContent = message;

  statusElement.append(spinner, text);
  statusElement.classList.add("is-loading");
  statusElement.setAttribute("aria-busy", "true");
}

function startLoadingMessages() {
  let messageIndex = 0;

  setLoadingStatus(LOADING_MESSAGES[messageIndex]);

  loadingMessageTimer = setInterval(() => {
    messageIndex = (messageIndex + 1) % LOADING_MESSAGES.length;
    setLoadingStatus(LOADING_MESSAGES[messageIndex]);
  }, 3500);
}

function createElement(tagName, className, text) {
  const element = document.createElement(tagName);

  if (className) {
    element.className = className;
  }

  if (text !== undefined) {
    element.textContent = text;
  }

  return element;
}

const DECODE_TIMEOUT_MS = 15_000;
const UNREADABLE_IMAGE_MESSAGE =
  "この画像は読み込めませんでした。JPEG・PNG形式の写真を選ぶか、カメラで撮影してください。";

/** 決まった時間で打ち切る（画像の読み込みが終わらずに画面が止まったままにならないようにする） */
function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("timeout")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** <img> で画像を読み込む（createImageBitmap が使えない・失敗する端末向け） */
function loadImageElement(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("decode"));
    };
    image.src = url;
  });
}

/*
 * 写真を描画できる形で読み込む。iPhone の HEIC など、createImageBitmap で読めない・
 * 終わらない場合があるため、時間を区切って <img> での読み込みも試す。
 */
async function decodeImage(file) {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await withTimeout(createImageBitmap(file), DECODE_TIMEOUT_MS);
      return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close?.() };
    } catch {
      // 下の <img> での読み込みを試す
    }
  }

  try {
    const image = await withTimeout(loadImageElement(file), DECODE_TIMEOUT_MS);
    return { source: image, width: image.naturalWidth, height: image.naturalHeight, close: () => {} };
  } catch {
    throw new Error(UNREADABLE_IMAGE_MESSAGE);
  }
}

// サーバーが受け付ける画像の大きさの上限（server.js の MAX_IMAGE_BYTES と同じ）
const MAX_ORIGINAL_BYTES = 10 * 1024 * 1024;

function isHeicFile(file) {
  return /^image\/hei[cf]/i.test(file.type || "") || /\.hei[cf]$/i.test(file.name || "");
}

/** ファイルをそのまま base64 にする */
function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || "");
      const separator = dataUrl.indexOf(",");
      if (separator < 0) reject(new Error("read"));
      else resolve(dataUrl.slice(separator + 1));
    };
    reader.onerror = () => reject(new Error("read"));
    reader.readAsDataURL(file);
  });
}

/*
 * 写真を縮小して JPEG にする。iPhone の HEIC 写真はブラウザで読めないことがあるため、
 * そのときは元の写真をそのまま送る（Gemini は HEIC を読める）。
 */
async function resizeImageToBase64(file) {
  try {
    return await resizeDecodableImage(file);
  } catch (error) {
    if (!isHeicFile(file)) throw error;

    if (file.size > MAX_ORIGINAL_BYTES) {
      throw new Error(
        "写真が大きすぎて送れませんでした。カメラで撮影し直すか、品目名で検索してください。",
      );
    }

    try {
      const imageBase64 = await readFileAsBase64(file);
      const mediaType = /heif/i.test(file.type || file.name) ? "image/heif" : "image/heic";
      return { imageBase64, mediaType };
    } catch {
      throw error;
    }
  }
}

async function resizeDecodableImage(file) {
  const bitmap = await decodeImage(file);

  if (!bitmap.width || !bitmap.height) {
    bitmap.close();
    throw new Error(UNREADABLE_IMAGE_MESSAGE);
  }

  const maxDimension = 1500;
  const scale = Math.min(
    1,
    maxDimension / Math.max(bitmap.width, bitmap.height),
  );
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;

  const context = canvas.getContext("2d");
  if (!context) {
    bitmap.close();
    throw new Error("画像を処理できませんでした。");
  }

  context.drawImage(bitmap.source, 0, 0, width, height);
  bitmap.close();

  const dataUrl = canvas.toDataURL("image/jpeg", 0.85);
  const separator = dataUrl.indexOf(",");

  if (separator < 0) {
    throw new Error("画像を送信用データに変換できませんでした。");
  }

  return {
    imageBase64: dataUrl.slice(separator + 1),
    mediaType: "image/jpeg",
  };
}

// script.js が保存している地域設定（今の街・前の街）
const LOCATION_STORAGE_KEY = "move-gomi-navi.locations";

const cityName = (cityId) => MUNICIPALITY_CONFIG[cityId]?.name ?? cityId;

/** 地域設定から今の街・前の街を取り出す（未設定なら初期設定を使う） */
function getSavedCities() {
  let saved = null;

  try {
    saved = JSON.parse(localStorage.getItem(LOCATION_STORAGE_KEY) || "null");
  } catch {
    saved = null;
  }

  const valid = (cityId) => Object.hasOwn(MUNICIPALITY_CONFIG, cityId ?? "");

  // 保存できない端末では、地域設定の画面で選ばれている自治体を使う
  const pick = (name) => {
    const savedCity = saved?.[name]?.city;
    if (valid(savedCity)) return savedCity;
    const selected = document.getElementById(`${name}-city`)?.value;
    return valid(selected) ? selected : Object.keys(MUNICIPALITY_CONFIG)[0];
  };

  return { currentCity: pick("current"), previousCity: pick("previous") };
}

/**
 * 判定結果に表示する欄と見出し。今の街 → 前の街の順に表示し、同じ街なら1つにまとめる。
 * 例：今＝世田谷・前＝中野なら「今の街：世田谷区」「前の街：中野区」。
 */
/** 今と前にまったく同じ場所（自治体・町名・丁目）が選ばれているか（1地域モード） */
function isSameSavedLocation() {
  try {
    const saved = JSON.parse(localStorage.getItem(LOCATION_STORAGE_KEY) || "null");
    return Boolean(
      saved?.current &&
      saved?.previous &&
      saved.current.city === saved.previous.city &&
      saved.current.town === saved.previous.town &&
      (saved.current.block || "") === (saved.previous.block || ""),
    );
  } catch {
    return false;
  }
}

function getSections({ currentCity, previousCity }) {
  if (currentCity === previousCity) {
    const label = isSameSavedLocation() ? "選んだ地域" : "今・前の街";
    return [{ key: "current", title: `${label}：${cityName(currentCity)}` }];
  }

  return [
    { key: "current", title: `今の街：${cityName(currentCity)}` },
    { key: "previous", title: `前の街：${cityName(previousCity)}` },
  ];
}

function createMunicipalitySection(title, records, candidateName) {
  const section = createElement("section", "ai-photo-municipality");
  section.append(createElement("h4", "ai-photo-municipality-title", title));

  if (!Array.isArray(records) || records.length === 0) {
    section.append(
      createElement(
        "p",
        "ai-photo-no-match",
        "同じ名前の品目が見つかりません。下のボタンで検索すると、似た品目を確認できます。",
      ),
    );
    return section;
  }

  for (const record of records) {
    const details = createElement("div", "ai-photo-record");

    // 候補と名前が違う品目（表記違い・複数該当）の場合は、どの品目の分別かを示す
    if (record.name && record.name !== candidateName) {
      details.append(
        createElement("p", "ai-photo-record-name", `品目：${record.name}`),
      );
    }

    details.append(
      createElement(
        "p",
        "ai-photo-category",
        record.category || "カテゴリ未登録",
      ),
      createElement(
        "p",
        "ai-photo-note",
        record.note || "注意事項はありません。",
      ),
    );

    section.append(details);
  }

  return section;
}

function selectCandidate(name, card) {
  if (!name || !itemSearch || !searchButton) return;

  selectingCandidate = true;

  resultsElement.replaceChildren();
  setStatus(`「${name}」を選択しました。通常の検索結果を表示しています。`);

  if (standardResults) {
    standardResults.hidden = false;
  }

  itemSearch.value = name;
  searchButton.click();
  itemSearch.focus();

  selectingCandidate = false;
}

function createResultCard(result, index, cities) {
  const sections = getSections(cities);
  const card = createElement("article", "ai-photo-result-card");
  const heading = createElement("div", "ai-photo-result-heading");

  heading.append(
    createElement(
      "h3",
      "ai-photo-item-name",
      result.name || `候補 ${index + 1}`,
    ),
  );

  // 今と前が別の区のときだけ「分別が変わります」を表示する
  if (result.classificationChanged && sections.length > 1) {
    heading.append(
      createElement("span", "ai-photo-change-badge", "分別が変わります"),
    );
  }

  card.append(heading);

  for (const { key, title } of sections) {
    card.append(createMunicipalitySection(title, result[key], result.name));
  }

  const selectButton = createElement(
    "button",
    "ai-photo-select-button",
    "この品目を選択して通常検索",
  );
  selectButton.type = "button";
  selectButton.addEventListener("click", (event) => {
    event.stopPropagation();
    selectCandidate(result.name, card);
  });

  card.append(selectButton);
  card.addEventListener("click", () => {
    selectCandidate(result.name, card);
  });

  return card;
}

function renderResults(results, cities) {
  resultsElement.replaceChildren();

  if (!Array.isArray(results) || results.length === 0) {
    showStandardResults();
    setStatus("候補が見つかりませんでした。名前で検索してください。");
    return;
  }

  const candidates = results.slice(0, 3);

  candidates.forEach((result, index) => {
    resultsElement.append(createResultCard(result, index, cities));
  });

  if (standardResults) {
    standardResults.hidden = true;
  }

  if (searchResult) {
    searchResult.classList.remove("hidden");
  }

  setStatus(`判定候補を${candidates.length}件表示しています。候補を選択できます。`);
}

const REQUEST_TIMEOUT_MS = 50_000;

/** 写真判定の候補を閉じたあと、通常の検索結果の欄を使えるように戻す */
function showStandardResults() {
  if (standardResults) {
    standardResults.hidden = false;
  }
}

// 判定中かどうか（判定中は次の写真を受け付けない）
let identifying = false;

/** 判定中は写真のボタンを押せないようにする（連打で二重に送らないため） */
function setPhotoButtonsBusy(busy) {
  identifying = busy;

  for (const fileInput of fileInputs) {
    fileInput.disabled = busy;
    fileInput.closest(".photo-btn")?.classList.toggle("is-disabled", busy);
  }
}

/*
 * 画像かどうか。HEIC は端末によって種類が空のまま渡されるため、拡張子でも判定する。
 * PDF などの画像以外は、ここで断る。
 */
function isImageFile(file) {
  if (file.type) return file.type.startsWith("image/");
  return /\.(jpe?g|png|webp|gif|heic|heif|avif|bmp)$/i.test(file.name || "");
}

async function identifyPhoto(file) {
  clearLoadingTimers();

  if (!isImageFile(file)) {
    setStatus("写真（JPEG・PNG・HEIC などの画像）を選んでください。PDFなどの画像以外のファイルは判定できません。");
    return;
  }

  setPhotoButtonsBusy(true);

  resultsElement.replaceChildren();
  setLoadingStatus("画像を最適化・縮小しています...");
  // 判定中の表示が画面の外にあっても気づけるように、表示位置まで動かす
  statusElement?.scrollIntoView({ block: "nearest", behavior: "smooth" });

  if (searchResult) {
    searchResult.classList.remove("hidden");
  }

  if (standardResults) {
    standardResults.hidden = true;
  }

  try {
    const { imageBase64, mediaType } = await resizeImageToBase64(file);

    startLoadingMessages();

    const fileKey = `${file.name}_${file.size}`;
    const requestCities = getSavedCities();

    // AIの応答がないまま画面が止まらないよう、一定時間で打ち切る（サーバー側は40秒で打ち切る）
    const controller = new AbortController();
    const requestTimer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    let response;

    try {
      response = await fetch("/api/identify", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          imageBase64,
          mediaType,
          fileKey,
          ...requestCities,
        }),
        signal: controller.signal,
      });
    } catch (error) {
      if (error?.name === "AbortError") {
        throw new Error(
          "AIの応答に時間がかかっています。少し待ってからもう一度お試しいただくか、品目名で検索してください。",
        );
      }

      throw new Error("サーバーに接続できませんでした。通信環境を確認してください。");
    } finally {
      clearTimeout(requestTimer);
    }

    let payload;

    try {
      payload = await response.json();
    } catch {
      // python3 -m http.server などで開いた場合は /api/identify が存在しない
      throw new Error(
        "写真判定のサーバーに接続できませんでした。「node server.js」でサーバーを起動しているか確認してください。",
      );
    }

    if (!response.ok) {
      throw new Error(payload.error || "写真判定に失敗しました。");
    }

    clearLoadingTimers();
    // サーバーが判定に使った街で表示する
    renderResults(payload.results, {
      currentCity: payload.currentCity ?? requestCities.currentCity,
      previousCity: payload.previousCity ?? requestCities.previousCity,
    });
  } catch (error) {
    clearLoadingTimers();
    showStandardResults();
    setStatus(error.message || "写真判定に失敗しました。");
  } finally {
    setPhotoButtonsBusy(false);
  }
}

if (statusElement && resultsElement) {
  for (const fileInput of fileInputs) {
    fileInput.addEventListener("change", (event) => {
      const file = event.target.files?.[0];
      if (!file || identifying) return;

      identifyPhoto(file);
      // 同じ写真をもう一度選んでも反応するように、選択状態を戻す
      event.target.value = "";
    });
  }
}

/*
 * 候補を選んでいないときに手入力検索を開始したら、
 * AI候補を閉じて既存の検索結果表示に戻します。
 */
if (itemSearch) {
  itemSearch.addEventListener("input", () => {
    if (selectingCandidate || identifying) return;

    // 「候補が見つかりませんでした」などの案内は、名前で入力し始めたら消す
    if (resultsElement.childElementCount === 0) {
      setStatus("");
      return;
    }

    clearLoadingTimers();
    resultsElement.replaceChildren();
    setStatus("");

    if (standardResults) {
      standardResults.hidden = false;
    }
  });
}