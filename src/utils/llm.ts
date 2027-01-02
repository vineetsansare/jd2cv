import { supabase } from './supabase';
import { CANDIDATE_GEMINI_MODELS, type LLMProvider } from './models';

export interface LLMConfig {
  provider: LLMProvider;
  apiKey: string;
  model: string;
}

export interface ATSAnalysis {
  matchedKeywords: string[];
  missingKeywords: string[];
  strengths: string[];
  weaknesses: string[];
  actionItems: string[];
}

export interface CVGenerationResult {
  cvMarkdown: string;
  atsScore: number;
  atsAnalysis: ATSAnalysis;
  humanFriendlyChanges: string[];
  coverLetter: string;
  linkedInMessage?: string;
  linkedInConnection?: string;
  remainingCredits?: number;
}

export type TargetLength = '1-page' | '2-page' | 'comprehensive';

/** Controls whether the CV generation preserves the user's uploaded layout or uses our template. */
export type LayoutMode = 'our-template' | 'preserve-layout';

// ─── Structured CV State (for Layout Preservation Pipeline) ──────────────────

/** A single experience entry in the structured CV. */
export interface CVStateExperience {
  id: string;
  role: string;
  company: string;
  dates: string;
  location: string;
  bullets: string[];
}

/** A skill category in the structured CV. */
export interface CVStateSkillCategory {
  category: string;
  items: string[];
}

/** An education entry in the structured CV. */
export interface CVStateEducation {
  degree: string;
  school: string;
  dates: string;
  location?: string;
}

/** An award entry in the structured CV. */
export interface CVStateAward {
  title: string;
  year: string;
  organization?: string;
}

/** Complete structured state of a CV — used for layout preservation pipeline. */
export interface CVState {
  header: {
    name: string;
    title: string;
  };
  contact?: {
    email?: string;
    phone?: string;
    location?: string;
    linkedin?: string;
  };
  summary: string;
  experience: CVStateExperience[];
  skills: CVStateSkillCategory[];
  education: CVStateEducation[];
  awards?: CVStateAward[];
  /** Catch-all for any other sections detected in the user's CV. */
  additionalSections?: { id: string; title: string; content: string[] }[];
}

/** Result from the structured CV generation pipeline. */
export interface StructuredCVResult {
  cvState: CVState;
  atsScore: number;
  atsAnalysis: ATSAnalysis;
  humanFriendlyChanges: string[];
  coverLetter: string;
  linkedInMessage?: string;
  linkedInConnection?: string;
  remainingCredits?: number;
}

export function getBackendUrl(): string {
  const envUrl = import.meta.env.VITE_BACKEND_URL;
  const isLocalhost = typeof window !== 'undefined' && 
    (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');

  if (isLocalhost) {
    return (envUrl && envUrl.includes('localhost')) ? envUrl : 'http://localhost:3001';
  }

  // In production / mobile (toolsby.vineetsansare.com or any non-localhost host)
  if (envUrl && !envUrl.includes('localhost') && !envUrl.includes('127.0.0.1')) {
    return envUrl.replace(/\/+$/, '');
  }

  return 'https://jd2cv.onrender.com';
}

const BACKEND_URL = getBackendUrl();
const SYSTEM_GEMINI_KEY = import.meta.env.VITE_GEMINI_API_KEY || '';

let lastWarmupAt = 0;
const WARMUP_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes

/**
 * Silently pings /health once per cooldown window when the user enters the workspace,
 * giving sleeping Render containers time to boot before the user clicks Generate.
 */
export function warmUpBackend(): void {
  if (!BACKEND_URL || typeof window === 'undefined') return;
  const now = Date.now();
  try {
    const stored = Number(sessionStorage.getItem('jd2cv_last_warmup') || '0');
    if (now - Math.max(lastWarmupAt, stored) < WARMUP_COOLDOWN_MS) return;
    lastWarmupAt = now;
    sessionStorage.setItem('jd2cv_last_warmup', String(now));
  } catch {
    if (now - lastWarmupAt < WARMUP_COOLDOWN_MS) return;
    lastWarmupAt = now;
  }

  fetch(`${BACKEND_URL}/health`, { method: 'GET', cache: 'no-store' }).catch(() => {
    // Ignore cold-start / network errors during silent pre-warm
  });
}

function sleepWithAbort(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const RETRYABLE_STATUS_CODES = new Set([429, 502, 503, 504]);

async function fetchWithWakeupRetry(
  url: string,
  init: RequestInit,
  delaysMs: number[] = [4000, 8000, 12000]
): Promise<Response> {
  let lastError: any = null;
  let lastResponse: Response | null = null;

  for (let attempt = 0; attempt <= delaysMs.length; attempt++) {
    if (init.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    try {
      const response = await fetch(url, init);
      if (!RETRYABLE_STATUS_CODES.has(response.status)) {
        return response;
      }
      lastResponse = response;
      console.warn(`[Backend] Received HTTP ${response.status} on attempt ${attempt + 1}; retrying after wakeup delay...`);
    } catch (err: any) {
      if (err?.name === 'AbortError') throw err;
      lastError = err;
      const isNetworkOrCorsError =
        err?.name === 'TypeError' ||
        /fetch|load failed|network/i.test(err?.message || '');
      if (!isNetworkOrCorsError) {
        throw err;
      }
      console.warn(`[Backend] Network/wakeup error on attempt ${attempt + 1}:`, err?.message || err);
    }

    if (attempt < delaysMs.length) {
      await sleepWithAbort(delaysMs[attempt], init.signal);
    }
  }

  if (lastResponse) return lastResponse;
  throw lastError;
}

async function callGeminiWithFailover(apiKey: string, contents: any[], signal?: AbortSignal): Promise<any> {
  let lastError: any = null;

  for (const model of CANDIDATE_GEMINI_MODELS) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents,
          generationConfig: {
            responseMimeType: 'application/json'
          }
        }),
        signal
      });

      if (resp.ok) {
        const data = await resp.json();
        const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
        return JSON.parse(rawText);
      }

      const err = await resp.json().catch(() => ({}));
      const errMsg = err.error?.message || `Status ${resp.status}`;
      lastError = new Error(errMsg);

      // If high demand (503), rate limit (429), or model not found (404), seamlessly cascade to next model
      if (
        resp.status === 503 || 
        resp.status === 429 || 
        resp.status === 404 || 
        resp.status === 500 ||
        errMsg.toLowerCase().includes('high demand') ||
        errMsg.toLowerCase().includes('overloaded') ||
        errMsg.toLowerCase().includes('resource has been exhausted')
      ) {
        console.warn(`Gemini model ${model} unavailable (${errMsg}), automatically switching to next model in cascade...`);
        continue;
      }

      throw new Error(errMsg);
    } catch (e: any) {
      lastError = e;
      const msg = e.message?.toLowerCase() || '';
      if (msg.includes('high demand') || msg.includes('overloaded') || msg.includes('503') || msg.includes('429')) {
        console.warn(`Model ${model} spike, cascading to next model...`);
        continue;
      }
    }
  }

  throw lastError || new Error('All AI models are temporarily busy. Please retry in a few moments.');
}

/**
 * Robust credit deduction helper for client-side execution.
 * First tries the Postgres RPC `deduct_credits`.
 * Falls back to atomic Supabase profiles update with balance validation and transaction ledger.
 */
export async function deductUserCredits(amount: number, action: string): Promise<number> {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session?.user?.id) {
    throw new Error('You must be signed in to perform this action.');
  }

  // 1. Try atomic database RPC function first
  try {
    const { data: rpcData, error: rpcError } = await supabase.rpc('deduct_credits', {
      p_user_id: session.user.id,
      p_amount: amount,
      p_action: action
    });

    if (!rpcError && rpcData) {
      if (rpcData.success === false) {
        const err: any = new Error(rpcData.error || 'Insufficient credits.');
        err.limitReached = true;
        err.requiredCredits = rpcData.required || amount;
        err.currentCredits = rpcData.current_balance ?? 0;
        throw err;
      }
      return rpcData.new_balance;
    }
  } catch (rpcErr: any) {
    if (rpcErr.limitReached) throw rpcErr;
    // Fall back to direct profile update if RPC does not exist or fails
  }

  // 2. Direct resilient fallback via Supabase
  const { data: profile, error: fetchErr } = await supabase
    .from('profiles')
    .select('credits_balance')
    .eq('id', session.user.id)
    .single();

  if (fetchErr || !profile) {
    throw new Error('Failed to retrieve user credit balance.');
  }

  const currentBalance = typeof profile.credits_balance === 'number' ? profile.credits_balance : 10;
  if (currentBalance < amount) {
    const err: any = new Error(`Insufficient credits. You have ${currentBalance} credits, but this action requires ${amount} credits.`);
    err.limitReached = true;
    err.requiredCredits = amount;
    err.currentCredits = currentBalance;
    throw err;
  }

  const newBalance = currentBalance - amount;
  const { error: updateErr } = await supabase
    .from('profiles')
    .update({ 
      credits_balance: newBalance,
      updated_at: new Date().toISOString()
    })
    .eq('id', session.user.id);

  if (updateErr) {
    console.error('Failed to deduct credits:', updateErr);
    throw new Error('Failed to update credit balance.');
  }

  // Non-blocking transaction logging to audit ledger
  try {
    await supabase.from('credit_transactions').insert({
      user_id: session.user.id,
      amount: -amount,
      balance_after: newBalance,
      action
    });
  } catch {
    // Non-blocking
  }

  return newBalance;
}

export async function generateCustomizedCV(
  config: LLMConfig,
  contextCVs: { name: string; text: string }[],
  jobDescription: string,
  aspirations: string,
  targetLength: TargetLength,
  signal?: AbortSignal
): Promise<CVGenerationResult> {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) {
    throw new Error('You must be signed in to perform this action.');
  }

  // If BACKEND_URL is available, execute through secure server proxy
  if (BACKEND_URL) {
    try {
      const response = await fetchWithWakeupRetry(`${BACKEND_URL}/api/llm/generate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`
        },
        body: JSON.stringify({
          provider: 'gemini',
          model: config.model || 'gemini-2.5-flash',
          contextCVs,
          jobDescription,
          aspirations,
          targetLength
        }),
        signal
      });

      if (response.ok) {
        return await response.json();
      }

      if (response.status === 402) {
        const errorData = await response.json().catch(() => ({}));
        const err: any = new Error(errorData.error || 'Insufficient credits to tailor CV.');
        err.limitReached = true;
        err.requiredCredits = errorData.requiredCredits || 10;
        err.currentCredits = errorData.currentCredits ?? 0;
        throw err;
      }

      if (response.status === 429 || response.status === 502 || response.status === 503 || response.status === 504) {
        throw new Error('The AI engine is currently waking up or experiencing high traffic. Please tap "Generate Optimized CV" again in a few seconds.');
      }

      const errorData = await response.json().catch(() => ({}));
      throw new Error(errorData.error || `Request failed with status ${response.status}`);
    } catch (err: any) {
      if (err.name === 'AbortError' || err.limitReached) throw err;
      console.warn('Backend proxy unreachable, attempting direct client fallback:', err);
      if (!config.apiKey && !SYSTEM_GEMINI_KEY) {
        throw new Error(
          err.name === 'TypeError' || /fetch|load failed|network/i.test(err.message || '')
            ? 'The AI engine is currently waking up or experiencing high traffic. Please tap "Generate Optimized CV" again in a few seconds.'
            : (err.message || 'AI engine is temporarily unavailable. Please try again.')
        );
      }
    }
  }

  // Direct client execution (e.g. GitHub Pages static deployment)
  const result = await callDirectLLMClient(config, contextCVs, jobDescription, aspirations, targetLength);
  
  // Deduct 10 credits upon successful generation
  const remainingCredits = await deductUserCredits(10, 'cv_generation');
  return {
    ...result,
    remainingCredits
  };
}

export async function autoFixCV(
  config: LLMConfig,
  currentMarkdown: string,
  jobDescription: string,
  atsAnalysis: ATSAnalysis,
  signal?: AbortSignal
): Promise<CVGenerationResult> {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) {
    throw new Error('You must be signed in to perform this action.');
  }

  const safeAtsAnalysis: ATSAnalysis = {
    matchedKeywords: Array.isArray(atsAnalysis?.matchedKeywords) ? atsAnalysis.matchedKeywords : [],
    missingKeywords: Array.isArray(atsAnalysis?.missingKeywords) ? atsAnalysis.missingKeywords : [],
    strengths: Array.isArray(atsAnalysis?.strengths) ? atsAnalysis.strengths : [],
    weaknesses: Array.isArray(atsAnalysis?.weaknesses) ? atsAnalysis.weaknesses : [],
    actionItems: Array.isArray(atsAnalysis?.actionItems) ? atsAnalysis.actionItems : []
  };
  const safeJobDescription = (jobDescription || '').trim() || 'Optimize for missing ATS keywords, executive impact, and role alignment.';

  // If BACKEND_URL is available, execute through secure server proxy
  if (BACKEND_URL) {
    try {
      const response = await fetchWithWakeupRetry(`${BACKEND_URL}/api/llm/auto-fix`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`
        },
        body: JSON.stringify({
          provider: 'gemini',
          model: config.model || 'gemini-2.5-flash',
          currentMarkdown,
          jobDescription: safeJobDescription,
          atsAnalysis: safeAtsAnalysis
        }),
        signal
      });

      if (response.ok) {
        return await response.json();
      }

      if (response.status === 402) {
        const errorData = await response.json().catch(() => ({}));
        const err: any = new Error(errorData.error || 'Insufficient credits for Auto-Fix.');
        err.limitReached = true;
        err.requiredCredits = errorData.requiredCredits || 5;
        err.currentCredits = errorData.currentCredits ?? 0;
        throw err;
      }

      if (response.status === 429 || response.status === 502 || response.status === 503 || response.status === 504) {
        throw new Error('The AI engine is currently waking up or experiencing high traffic. Please try again in a few seconds.');
      }

      const errorData = await response.json().catch(() => ({}));
      throw new Error(errorData.error || `Auto-fix request failed with status ${response.status}`);
    } catch (err: any) {
      if (err.name === 'AbortError' || err.limitReached) throw err;
      console.warn('Backend proxy unreachable, attempting direct client fallback:', err);
      if (!config.apiKey && !SYSTEM_GEMINI_KEY) {
        throw new Error(
          err.name === 'TypeError' || /fetch|load failed|network/i.test(err.message || '')
            ? 'The AI engine is currently waking up or experiencing high traffic. Please try again in a few seconds.'
            : (err.message || 'AI engine is temporarily unavailable. Please try again.')
        );
      }
    }
  }

  // Direct client execution
  const result = await callDirectAutoFixClient(config, currentMarkdown, jobDescription, atsAnalysis);
  
  // Deduct 5 credits upon successful auto-fix
  const remainingCredits = await deductUserCredits(5, 'auto_fix');
  return {
    ...result,
    remainingCredits
  };
}

async function callDirectLLMClient(
  config: LLMConfig,
  contextCVs: { name: string; text: string }[],
  jobDescription: string,
  aspirations: string,
  targetLength: TargetLength
): Promise<CVGenerationResult> {
  const apiKey = config.apiKey || SYSTEM_GEMINI_KEY;
  if (!apiKey) {
    throw new Error('Cloud AI engine is currently waking up or experiencing high traffic. Please tap "Generate Optimized CV" again in a few moments.');
  }

  let lengthConstraint = "";
  if (targetLength === '1-page') {
    lengthConstraint = "STRICT 1-PAGE PHYSICAL PRINT CEILING (MAX 280-320 WORDS TOTAL):\n" +
      "- The generated resume MUST physically fit onto EXACTLY 1 SINGLE A4 PAGE without spilling onto Page 2.\n" +
      "- EXECUTIVE PROFILE: Exactly 2 concise sentences (max 35-40 words).\n" +
      "- PROFESSIONAL EXPERIENCE: Provide 2-3 high-impact bullet points for top 2-3 recent/relevant roles.\n" +
      "- UNBROKEN CAREER TIMELINE CONSOLIDATION: For roles older than 6 years, NEVER omit them. Consolidate each older role into a single 1-line career note (e.g. '### Senior Software Engineer | 06/2016 – 03/2017\\n*Mobond Consultancy | Mumbai, India*\\n- Engineered m-Indicator transit app using Swift & push notifications, achieving 20k+ downloads.').\n" +
      "- TECHNICAL SKILLS: Maximum 4 category bullet lines.\n" +
      "- DO NOT EXCEED 320 WORDS TOTAL OR IT WILL SPILL ONTO PAGE 2!";
  } else if (targetLength === '2-page') {
    lengthConstraint = "STRICT 2-PAGE PHYSICAL PRINT CEILING (MAX 600-720 WORDS TOTAL):\n" +
      "- The generated resume MUST fit onto EXACTLY 2 A4 PAGES without spilling onto Page 3.\n" +
      "- Provide 3 bullets per major role over the last 10-12 years. For older roles, provide 1-2 tight bullet points to maintain a 100% unbroken career timeline without exceeding 720 words total.";
  } else {
    lengthConstraint = "Comprehensive CV Format: Provide a detailed multi-page CV with a 100% unbroken career timeline.";
  }

  const systemPrompt = `You are a World-Class Executive Resume Architect & Former VP of Talent at Fortune 500 tech enterprises.
Rewrite a candidate's resume/career history to perfectly align with a target Job Description (JD) and write a customized cover letter.

OUTPUT STRUCTURE RULES:
1. HEADER:
# Candidate Name
*Target Job Title / Specialization*
email@domain.com | +971-55-555-5555 | City, Country | linkedin.com/in/username

2. SECTION HEADINGS (Always use standard Markdown H2):
## EXECUTIVE PROFILE
Two concise, high-impact sentences highlighting core leadership and domain expertise.

## PROFESSIONAL EXPERIENCE
For every job role use EXACT format:
### Job Title | MM/YYYY – Present (or MM/YYYY – MM/YYYY)
*Company Name | City, Country*
- Bullet points starting with strong action verbs using Google X-Y-Z formula ("Accomplished [X] as measured by [Y], by doing [Z]"). In EVERY bullet point, strategically bold 2-4 critical phrases using **bold** (e.g., quantifiable metrics like **30% surge**, **25,000+ accounts**, and tech like **MVVM**, **CI/CD**, **WebdriverIO**).

## TECHNICAL SKILLS & COMPETENCIES
- **Mobile & Architecture**: React Native, Android, iOS, Swift, Kotlin...
- **Languages & Frameworks**: TypeScript, JavaScript, Node.js, SQL...
- **Cloud & DevOps**: CI/CD, Fastlane, Docker, AWS, GCP...
- **Leadership & Process**: Technical Leadership, Agile (Scrum), Mentoring, Generative AI...

## EDUCATION
### Degree Name | YYYY – YYYY
*University Name | City, Country*

## AWARDS & RECOGNITION
### Award Name | YYYY | Organization

3. PRESERVE FACTUAL TRUTH: Never invent companies or titles, but re-frame bullet points to highlight maximum relevance to the JD.
4. UNBROKEN CAREER TIMELINE: Keep chronological order with zero unexplained gaps.
5. ${lengthConstraint}
6. ATS COMPLIANCE SCORING: Calculate realistic match score (0-100), identify matched keywords, missing keywords, strengths, weaknesses, and action items.
7. CUSTOM COVER LETTER: Write a short, punchy 3-paragraph executive cover letter (under 150 words total) targeted to the hiring team in the JD.
8. LINKEDIN OUTREACH:
   - "linkedInMessage": A concise, tailored direct message or InMail (under 130 words) to the hiring manager or job poster introducing yourself, referencing 1-2 core achievements, and expressing direct interest in the role.
   - "linkedInConnection": A personalized LinkedIn connection request note for the job poster. CRITICAL REQUIREMENT: This note MUST be strictly under 300 characters total (including all spaces and punctuation) to comply with LinkedIn's hard limit.

Return valid JSON matching schema: {"cvMarkdown": string, "atsScore": number, "atsAnalysis": {"matchedKeywords":[], "missingKeywords":[], "strengths":[], "weaknesses":[], "actionItems":[]}, "humanFriendlyChanges":[], "coverLetter": string, "linkedInMessage": string, "linkedInConnection": string}`;

  const userPrompt = `TARGET JOB DESCRIPTION:\n${jobDescription}\n\nCANDIDATE CAREER HISTORY:\n${contextCVs.map((cv, idx) => `[Profile #${idx + 1}: ${cv.name}]\n${cv.text}`).join('\n\n')}\n\n${aspirations ? `USER ASPIRATIONS: ${aspirations}\n` : ''}`;

  if (config.provider === 'openai' && config.apiKey) {
    const resp = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${config.apiKey}`
      },
      body: JSON.stringify({
        model: config.model || 'gpt-4o-mini',
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ]
      })
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.error?.message || `OpenAI API Error: ${resp.statusText}`);
    }
    const data = await resp.json();
    const raw = JSON.parse(data.choices[0].message.content);
    return {
      cvMarkdown: raw.cvMarkdown || raw.markdown || '',
      atsScore: typeof raw.atsScore === 'number' ? raw.atsScore : 85,
      atsAnalysis: raw.atsAnalysis || { matchedKeywords: [], missingKeywords: [], strengths: [], weaknesses: [], actionItems: [] },
      humanFriendlyChanges: raw.humanFriendlyChanges || [],
      coverLetter: raw.coverLetter || '',
      linkedInMessage: raw.linkedInMessage || '',
      linkedInConnection: raw.linkedInConnection ? raw.linkedInConnection.slice(0, 298) : ''
    };
  }

  // Execute with Resilient Gemini Auto-Failover Cascade
  const contents = [
    { role: 'user', parts: [{ text: `${systemPrompt}\n\n${userPrompt}\n\nReturn JSON matching schema.` }] }
  ];

  const raw = await callGeminiWithFailover(apiKey, contents);
  return {
    cvMarkdown: raw.cvMarkdown || raw.markdown || '',
    atsScore: typeof raw.atsScore === 'number' ? raw.atsScore : 85,
    atsAnalysis: raw.atsAnalysis || { matchedKeywords: [], missingKeywords: [], strengths: [], weaknesses: [], actionItems: [] },
    humanFriendlyChanges: raw.humanFriendlyChanges || [],
    coverLetter: raw.coverLetter || '',
    linkedInMessage: raw.linkedInMessage || '',
    linkedInConnection: raw.linkedInConnection ? raw.linkedInConnection.slice(0, 298) : ''
  };
}

async function callDirectAutoFixClient(
  config: LLMConfig,
  currentMarkdown: string,
  jobDescription: string,
  atsAnalysis: ATSAnalysis
): Promise<CVGenerationResult> {
  const apiKey = config.apiKey || SYSTEM_GEMINI_KEY;
  if (!apiKey) {
    throw new Error('Cloud AI engine is currently waking up or experiencing high traffic. Please tap "Auto-Fix" again in a few moments.');
  }

  const systemPrompt = `You are a World-Class Executive Resume Architect & ATS Optimization Specialist.
Your task is to rewrite and optimize an existing CV to seamlessly and organically weave in missing keywords from the target Job Description (JD), while preserving all factual truth and the exact executive formatting structure.

OUTPUT STRUCTURE RULES:
1. HEADER (Top of document ONLY - NEVER duplicate header, name, or contact details inside any section):
# Candidate Name
*Target Job Title / Specialization*
email@domain.com | +971-55-555-5555 | City, Country | linkedin.com/in/username

2. SECTION HEADINGS (Always use standard Markdown H2):
## EXECUTIVE PROFILE
Two concise, high-impact sentences highlighting core leadership and domain expertise with target keywords organically integrated.

## PROFESSIONAL EXPERIENCE
For every job role use EXACT format:
### Job Title | MM/YYYY – Present (or MM/YYYY – MM/YYYY)
*Company Name | City, Country*
- Bullet points starting with strong action verbs using Google X-Y-Z formula ("Accomplished [X] as measured by [Y], by doing [Z]") with **Key Tech / Skill** bolded.

## TECHNICAL SKILLS & COMPETENCIES
- **Mobile & Architecture**: React Native, Android, iOS, Swift, Kotlin...
- **Languages & Frameworks**: TypeScript, JavaScript, Node.js, SQL...
- **Cloud & DevOps**: CI/CD, Fastlane, Docker, AWS, GCP...
- **Leadership & Process**: Technical Leadership, Agile (Scrum), Mentoring, Generative AI...

## EDUCATION
### Degree Name | YYYY – YYYY
*University Name | City, Country*

## AWARDS & RECOGNITION
### Award Name | YYYY | Organization

3. RETURN FORMAT: Return valid JSON matching schema:
{"cvMarkdown": string, "atsScore": number, "atsAnalysis": {"matchedKeywords":[], "missingKeywords":[], "strengths":[], "weaknesses":[], "actionItems":[]}, "humanFriendlyChanges":[], "coverLetter": string}`;

  const userPrompt = `CURRENT CV TO ENHANCE:\n${currentMarkdown}\n\nTARGET JOB DESCRIPTION:\n${jobDescription}\n\nMISSING KEYWORDS TO INCORPORATE ORGANICALLY:\n${atsAnalysis.missingKeywords.join(', ')}`;

  if (config.provider === 'openai' && config.apiKey) {
    const resp = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${config.apiKey}`
      },
      body: JSON.stringify({
        model: config.model || 'gpt-4o-mini',
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ]
      })
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.error?.message || `OpenAI API Error: ${resp.statusText}`);
    }
    const data = await resp.json();
    const raw = JSON.parse(data.choices[0].message.content);
    return {
      cvMarkdown: raw.cvMarkdown || raw.markdown || raw.cv_markdown || currentMarkdown,
      atsScore: typeof raw.atsScore === 'number' ? raw.atsScore : 95,
      atsAnalysis: raw.atsAnalysis || {
        matchedKeywords: [...(atsAnalysis.matchedKeywords || []), ...(atsAnalysis.missingKeywords || [])],
        missingKeywords: [],
        strengths: atsAnalysis.strengths || [],
        weaknesses: [],
        actionItems: []
      },
      humanFriendlyChanges: raw.humanFriendlyChanges || ['Organically incorporated missing keywords across experience and competencies.'],
      coverLetter: raw.coverLetter || ''
    };
  }

  const contents = [
    { role: 'user', parts: [{ text: `${systemPrompt}\n\n${userPrompt}\n\nReturn JSON matching schema.` }] }
  ];

  const raw = await callGeminiWithFailover(apiKey, contents);
  return {
    cvMarkdown: raw.cvMarkdown || raw.markdown || raw.cv_markdown || currentMarkdown,
    atsScore: typeof raw.atsScore === 'number' ? raw.atsScore : 95,
    atsAnalysis: raw.atsAnalysis || {
      matchedKeywords: [...(atsAnalysis.matchedKeywords || []), ...(atsAnalysis.missingKeywords || [])],
      missingKeywords: [],
      strengths: atsAnalysis.strengths || [],
      weaknesses: [],
      actionItems: []
    },
    humanFriendlyChanges: raw.humanFriendlyChanges || ['Organically incorporated missing keywords across experience and competencies.'],
    coverLetter: raw.coverLetter || ''
  };
}

// Client-side helpers for managing Credit Purchases
export async function createCreditCheckout(packId: 'starter' | 'job_hunter' | 'power'): Promise<{ mode: string; checkoutUrl?: string; message?: string }> {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('User not authenticated');

  const backend = BACKEND_URL || 'http://localhost:3001';
  const response = await fetch(`${backend}/api/payments/create-checkout`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${session.access_token}`
    },
    body: JSON.stringify({ packId })
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to initiate checkout');
  }

  return response.json();
}

export async function completeCreditPurchase(packId: 'starter' | 'job_hunter' | 'power'): Promise<{ success: boolean; newBalance: number; message: string }> {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('User not authenticated');

  const backend = BACKEND_URL || 'http://localhost:3001';
  const response = await fetch(`${backend}/api/payments/complete-purchase`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${session.access_token}`
    },
    body: JSON.stringify({ packId })
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to complete credit purchase');
  }

  return response.json();
}




// ─── Structured CV Generation (Layout Preservation Pipeline) ─────────────────

const STRUCTURED_CV_SCHEMA_DESCRIPTION = `{
  "header": { "name": "Full name", "title": "Target job title" },
  "contact": { "email": "...", "phone": "...", "location": "...", "linkedin": "..." },
  "summary": "2-3 sentence executive summary",
  "experience": [
    {
      "id": "exp_0",
      "role": "Job Title",
      "company": "Company Name",
      "dates": "MM/YYYY – MM/YYYY",
      "location": "City, Country",
      "bullets": ["Achievement 1", "Achievement 2", "Achievement 3"]
    }
  ],
  "skills": [
    { "category": "Category Name", "items": ["Skill1", "Skill2"] }
  ],
  "education": [
    { "degree": "Degree Name", "school": "University", "dates": "YYYY – YYYY", "location": "City" }
  ],
  "awards": [
    { "title": "Award Name", "year": "YYYY", "organization": "Org Name" }
  ],
  "additionalSections": [
    { "id": "section_id", "title": "Section Title", "content": ["Paragraph 1", "Paragraph 2"] }
  ],
  "atsScore": 85,
  "atsAnalysis": {
    "matchedKeywords": [], "missingKeywords": [],
    "strengths": [], "weaknesses": [], "actionItems": []
  },
  "humanFriendlyChanges": ["Change 1", "Change 2"],
  "coverLetter": "Short 3-paragraph cover letter"
}`;

/**
 * Two-pass structured CV generation for the layout preservation pipeline.
 *
 * Pass 1: Digitize the uploaded CV text into a structured CVState JSON.
 * Pass 2: Optimize the CVState content for the target Job Description.
 *
 * This function replaces `generateCustomizedCV` when the user chooses
 * "Preserve my CV layout".
 */
export async function generateStructuredCV(
  config: LLMConfig,
  cvText: string,
  jobDescription: string,
  aspirations: string,
  signal?: AbortSignal
): Promise<StructuredCVResult> {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) {
    throw new Error('You must be signed in to perform this action.');
  }

  const apiKey = config.apiKey || SYSTEM_GEMINI_KEY;
  if (!apiKey) {
    throw new Error('Cloud AI engine is currently waking up or experiencing high traffic. Please tap "Generate Optimized CV" again in a few moments.');
  }

  // ── Unified Structured Extraction & Optimization (High-Speed) ─────────

  const unifiedPrompt = `You are a World-Class Executive Resume Architect & ATS Optimization Specialist.

Given this BASE RESUME and TARGET JOB DESCRIPTION, extract the candidate's career history and optimize ALL bullets, executive summary, and skills to align directly with the JD while maintaining 100% factual accuracy.

BASE RESUME TEXT:
${cvText}

TARGET JOB DESCRIPTION:
${jobDescription}

${aspirations ? `USER ASPIRATIONS: ${aspirations}\n` : ''}
OUTPUT SPECIFICATION:
Return valid JSON matching this EXACT schema:
${STRUCTURED_CV_SCHEMA_DESCRIPTION}

RULES:
1. FACTUAL TRUTH: Retain exact real company names, job titles, education, and dates from the base resume. Never invent companies, roles, or degrees.
2. REFRAME BULLETS WITH STRATEGIC KEYWORD BOLDING: Rewrite experience bullets using the Google X-Y-Z formula ("Accomplished [X] as measured by [Y], by doing [Z]") to emphasize capabilities matching the JD.
CRITICAL BOLDING RULE: In EVERY single bullet point, you MUST bold 2-4 key phrases using markdown **bold**:
- Bold quantifiable metrics, numbers, percentages & scale (e.g. **30% engagement surge**, **25,000+ accounts**, **AED 200M+ in trading turnover**, **40% reduction**, **90%+ code coverage**, **25+ technical hires**, **40–50% faster**, **200+ engineers**).
- Bold key architectures, technologies & patterns (e.g. **MVVM architectures**, **WebdriverIO**, **Generative AI tools**, **Swift frameworks**, **Fastlane and Jenkins**, **CI/CD pipelines**, **OAuth, GDPR, and PCI-DSS**, **security-by-design**).
- Bold high-impact leadership milestones and awards (e.g. **greenfield delivery**, **ENBD GEM Award (2023)**).
Every bullet point must have rich, prominent bolding just like a top-tier executive resume.
3. SKILLS DOMAINS: Group skills into clear categories matching the candidate's expertise and JD priorities (e.g. Leadership & Management, Architecture & Design, DevOps & Automation, Programming & Tech Stack, AI Tools).
4. EXECUTIVE SUMMARY: Write a compelling 2-3 sentence executive profile addressing the target role.
5. ATS SCORE & ANALYSIS: Calculate a realistic match score (0-100) and populate matched/missing keywords, strengths, weaknesses, action items.
6. COVER LETTER: Include a concise, professional 3-paragraph cover letter under 150 words.`;

  let optimizedResult: any;

  if (config.provider === 'openai' && config.apiKey) {
    const resp = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${config.apiKey}`
      },
      body: JSON.stringify({
        model: config.model || 'gpt-4o-mini',
        response_format: { type: 'json_object' },
        messages: [
          { role: 'user', content: unifiedPrompt }
        ]
      }),
      signal
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.error?.message || `OpenAI API Error: ${resp.statusText}`);
    }
    const data = await resp.json();
    optimizedResult = JSON.parse(data.choices[0].message.content);
  } else {
    const contents = [
      { role: 'user', parts: [{ text: `${unifiedPrompt}\n\nReturn valid JSON matching schema.` }] }
    ];
    optimizedResult = await callGeminiWithFailover(apiKey, contents, signal);
  }

  // ── Normalize and return ───────────────────────────────────────────────

  const resultCvState: CVState = {
    header: optimizedResult.header || { name: '', title: '' },
    contact: optimizedResult.contact,
    summary: optimizedResult.summary || '',
    experience: optimizedResult.experience || [],
    skills: optimizedResult.skills || [],
    education: optimizedResult.education || [],
    awards: optimizedResult.awards,
    additionalSections: optimizedResult.additionalSections,
  };

  const remainingCredits = await deductUserCredits(10, 'cv_generation');

  return {
    cvState: resultCvState,
    atsScore: typeof optimizedResult.atsScore === 'number' ? optimizedResult.atsScore : 75,
    atsAnalysis: optimizedResult.atsAnalysis || {
      matchedKeywords: [],
      missingKeywords: [],
      strengths: [],
      weaknesses: [],
      actionItems: [],
    },
    humanFriendlyChanges: optimizedResult.humanFriendlyChanges || [],
    coverLetter: optimizedResult.coverLetter || '',
    remainingCredits,
  };
}

/**
 * Convert a CVState back to Markdown format (for preview in the existing UI).
 * This allows the structured pipeline to integrate with the current
 * Markdown-based preview and print flow.
 */
export function cvStateToMarkdown(state: CVState): string {
  const lines: string[] = [];

  // Header
  lines.push(`# ${state.header.name}`);
  lines.push(`*${state.header.title}*`);

  // Contact row
  if (state.contact) {
    const contactParts: string[] = [];
    if (state.contact.email) contactParts.push(state.contact.email);
    if (state.contact.phone) contactParts.push(state.contact.phone);
    if (state.contact.location) contactParts.push(state.contact.location);
    if (state.contact.linkedin) contactParts.push(state.contact.linkedin);
    if (contactParts.length > 0) {
      lines.push(contactParts.join(' | '));
    }
  }
  lines.push('');

  // Summary
  if (state.summary) {
    lines.push('## Executive Profile');
    lines.push(state.summary);
    lines.push('');
  }

  // Experience
  if (state.experience.length > 0) {
    lines.push('## Professional Experience');
    for (const exp of state.experience) {
      lines.push(`### ${exp.role} | ${exp.dates}`);
      lines.push(`*${exp.company} | ${exp.location}*`);
      for (const bullet of exp.bullets) {
        lines.push(`- ${bullet}`);
      }
      lines.push('');
    }
  }

  // Skills
  if (state.skills.length > 0) {
    lines.push('## Technical Skills & Competencies');
    for (const skill of state.skills) {
      lines.push(`- **${skill.category}** — ${skill.items.join(', ')}`);
    }
    lines.push('');
  }

  // Education
  if (state.education.length > 0) {
    lines.push('## Education');
    for (const edu of state.education) {
      lines.push(`### ${edu.degree} | ${edu.dates}`);
      lines.push(`*${edu.school}${edu.location ? ` | ${edu.location}` : ''}*`);
      lines.push('');
    }
  }

  // Awards
  if (state.awards && state.awards.length > 0) {
    lines.push('## Awards & Recognition');
    for (const award of state.awards) {
      lines.push(`### ${award.title} | ${award.year}${award.organization ? ` | ${award.organization}` : ''}`);
    }
    lines.push('');
  }

  // Additional sections (e.g. Core Impact & Career Highlights)
  if (state.additionalSections) {
    for (const section of state.additionalSections) {
      lines.push(`## ${section.title}`);
      for (const content of section.content) {
        lines.push(content.startsWith('-') || content.startsWith('•') ? content : `- ${content}`);
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}

export interface DocxOptimizationResult {
  replacements: Record<number, string>;
  atsScore: number;
  atsAnalysis: ATSAnalysis;
  humanFriendlyChanges: string[];
  coverLetter: string;
  previewMarkdown: string;
  remainingCredits?: number;
}

/**
 * Exact in-place paragraph slot optimization for DOCX files.
 *
 * Receives the indexed non-empty paragraphs of the user's uploaded DOCX,
 * instructs the LLM to optimize bullets and skills for the target JD while
 * strictly preserving headings, contact info, dates, and non-work sections.
 */
export async function optimizeDocxParagraphs(
  config: LLMConfig,
  paragraphs: { id: number; text: string }[],
  jobDescription: string,
  aspirations: string,
  signal?: AbortSignal
): Promise<DocxOptimizationResult> {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) {
    throw new Error('You must be signed in to perform this action.');
  }

  const apiKey = config.apiKey || SYSTEM_GEMINI_KEY;
  if (!apiKey) {
    throw new Error('Cloud AI engine is currently waking up or experiencing high traffic. Please tap "Generate Optimized CV" again in a few moments.');
  }

  const prompt = `You are a World-Class Executive Resume Architect & ATS Optimization Specialist.
You are tasked with optimizing an existing resume for a specific Job Description by replacing its exact paragraph contents IN-PLACE.

=== TARGET JOB DESCRIPTION ===
${jobDescription || 'Optimize for high-impact leadership, quantified achievements, and target industry relevance.'}

=== USER ASPIRATIONS / CONTEXT ===
${aspirations || 'None provided'}

=== ORIGINAL DOCUMENT PARAGRAPHS (INDEXED) ===
${JSON.stringify(paragraphs, null, 2)}

=== YOUR INSTRUCTIONS ===
1. You must return an optimized JSON object containing the exact replacements for each paragraph ID.
2. CRITICAL PRESERVATION RULES:
   - SECTION HEADINGS & LABELS (e.g., "+ Work experience", "+ Education", "+ Contact", "+ Skills", "+ Hobbies", "Languages", "References", etc.): MUST remain 100% UNCHANGED in the replacements map (return the exact same string).
   - CONTACT INFO & DATES & INSTITUTIONS: Keep email, phone, location, links, company names, institution names, degree titles, and employment dates factually accurate to the original document.
   - HOBBIES & INTERESTS: Keep factually intact; do not wipe them out.
   - HEADLINE / TARGET TITLE: You may fine-tune the candidate's subtitle/title to perfectly match the target JD.
3. CONTENT OPTIMIZATION RULES:
   - EXPERIENCE BULLET POINTS: Heavily tailor bullet points to the target Job Description using the Google X-Y-Z formula ("Accomplished [X], measured by [Y], by doing [Z]").
   - BOLD KEYWORDS & METRICS: Use markdown **bold** syntax (e.g. **$1.2M**, **React**, **reduced latency by 45%**) on impactful metrics and keywords so the DOCX generator bolds them automatically!
   - SKILLS: Replace each individual skill paragraph with 1 concise, tailored skill/competency that directly targets the JD. Maintain the 1-to-1 paragraph mapping.
4. RETURN FORMAT:
Return a strictly valid JSON object matching this schema:
{
  "replacements": {
    "0": "Alexander Martensson",
    "1": "Target Title",
    ...
  },
  "atsScore": 88,
  "atsAnalysis": {
    "matchedKeywords": ["keyword1", "keyword2"],
    "missingKeywords": ["keyword3"],
    "strengths": ["Clear metric-driven impact"],
    "weaknesses": ["Minor gaps in specific tooling"],
    "actionItems": ["Highlight target skills in interview"]
  },
  "humanFriendlyChanges": [
    "Transformed clinical experience bullets with Google X-Y-Z metric formula",
    "Aligned skill tags directly with target role requirements",
    "Preserved original document layout, headings, and color styling"
  ],
  "coverLetter": "Compelling 3-paragraph cover letter tailored to the job description."
}`;

  let rawJson: any;

  if (config.provider === 'openai') {
    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: config.model || 'gpt-4o',
        messages: [
          { role: 'system', content: 'You are an expert resume optimizer. Return ONLY valid JSON.' },
          { role: 'user', content: prompt }
        ],
        response_format: { type: 'json_object' },
        temperature: 0.3,
      }),
      signal,
    });

    if (!response.ok) {
      const err = await response.json().catch(() => ({}));
      throw new Error(err.error?.message || `OpenAI API error: ${response.status}`);
    }

    const data = await response.json();
    rawJson = JSON.parse(data.choices[0].message.content);
  } else {
    const contents = [
      { role: 'user', parts: [{ text: `${prompt}\n\nReturn ONLY a valid JSON object matching the requested schema.` }] }
    ];
    rawJson = await callGeminiWithFailover(apiKey, contents, signal);
  }

  const numReplacements: Record<number, string> = {};
  if (rawJson && rawJson.replacements && typeof rawJson.replacements === 'object') {
    for (const [k, v] of Object.entries(rawJson.replacements)) {
      numReplacements[Number(k)] = String(v);
    }
  }

  // Generate a clean preview markdown string from the replaced paragraphs
  const previewLines: string[] = [];
  paragraphs.forEach(p => {
    const text = numReplacements[p.id] ?? p.text;
    if (text && text.trim()) {
      previewLines.push(text);
    }
  });
  const previewMarkdown = previewLines.join('\n\n');

  const remainingCredits = await deductUserCredits(10, 'docx_optimize');

  return {
    replacements: numReplacements,
    atsScore: typeof rawJson?.atsScore === 'number' ? rawJson.atsScore : 85,
    atsAnalysis: rawJson?.atsAnalysis || {
      matchedKeywords: [],
      missingKeywords: [],
      strengths: [],
      weaknesses: [],
      actionItems: [],
    },
    humanFriendlyChanges: rawJson?.humanFriendlyChanges || [],
    coverLetter: rawJson?.coverLetter || '',
    previewMarkdown,
    remainingCredits,
  };
}

// ─── Agent Personal Access Token Helpers (Claude MCP & External Connectors) ──

export interface AgentTokenRecord {
  id: string;
  name: string;
  last_used_at: string | null;
  created_at: string;
}

export interface CreatedTokenResponse {
  token: string;
  id: string;
  name: string;
  createdAt: string;
  warning: string;
}

export async function getAgentTokens(): Promise<AgentTokenRecord[]> {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) return [];

  const targetUrl = BACKEND_URL;
  if (!targetUrl) return [];

  const response = await fetch(`${targetUrl}/api/agent/tokens`, {
    headers: {
      'Authorization': `Bearer ${session.access_token}`
    }
  });

  if (!response.ok) return [];
  const data = await response.json().catch(() => ({}));
  return data.tokens || [];
}

export async function createAgentToken(name: string): Promise<CreatedTokenResponse> {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('User not authenticated');

  const targetUrl = BACKEND_URL;
  if (!targetUrl) throw new Error('Backend URL is not configured');

  const response = await fetch(`${targetUrl}/api/agent/tokens`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${session.access_token}`
    },
    body: JSON.stringify({ name })
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to create agent token');
  }

  return response.json();
}

export async function revokeAgentToken(id: string): Promise<void> {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('User not authenticated');

  const targetUrl = BACKEND_URL;
  if (!targetUrl) throw new Error('Backend URL is not configured');

  const response = await fetch(`${targetUrl}/api/agent/tokens/${id}`, {
    method: 'DELETE',
    headers: {
      'Authorization': `Bearer ${session.access_token}`
    }
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to revoke token');
  }
}

/**
 * Generates smart fallback LinkedIn outreach copy when viewing historical CVs
 * or when the LLM did not return LinkedIn fields.
 */
export function generateFallbackLinkedInOutreach(
  cvMarkdown: string,
  jobDescription?: string
): { message: string; connectionRequest: string } {
  const lines = (cvMarkdown || '').split('\n').map(l => l.trim()).filter(Boolean);
  let candidateName = 'Candidate';
  let candidateTitle = '';

  for (const line of lines) {
    if (line.startsWith('# ') && candidateName === 'Candidate') {
      candidateName = line.replace(/^#\s+/, '').trim();
    } else if (
      (line.startsWith('## ') || line.startsWith('*')) &&
      !candidateTitle &&
      !line.toUpperCase().includes('PROFILE') &&
      !line.toUpperCase().includes('EXPERIENCE') &&
      !line.toUpperCase().includes('EDUCATION') &&
      !line.toUpperCase().includes('SKILLS')
    ) {
      candidateTitle = line.replace(/^[#\*_\s]+|[#\*_\s]+$/g, '').trim();
    }
  }

  let targetRole = candidateTitle || 'the role';
  if (jobDescription) {
    const jdLines = jobDescription.split('\n').map(l => l.trim()).filter(Boolean);
    const firstJdLine = jdLines[0] || '';
    if (firstJdLine.length > 3 && firstJdLine.length < 50 && !firstJdLine.includes('http')) {
      targetRole = firstJdLine.replace(/^(Job Title|Position|Role|Title):\s*/i, '');
    }
  }

  const message = `Hi [Hiring Team / Job Poster],

I noticed the ${targetRole} opportunity and wanted to reach out directly. With my background in ${candidateTitle || 'delivering high-impact technical and business solutions'}, my experience aligns very closely with your team's goals.

I would love the opportunity to briefly connect and discuss how my expertise can deliver immediate value to this position. Looking forward to speaking!

Best regards,
${candidateName}`;

  // Build a personalized note strictly under 300 characters
  let connectionRequest = `Hi! I saw your ${targetRole} role and wanted to connect. With my experience in ${candidateTitle || 'this space'}, I'd love to follow your team's work and stay in touch!`;
  if (connectionRequest.length > 290) {
    connectionRequest = `Hi! I saw the ${targetRole} opening and wanted to connect. With my background, I'm very interested in your team's work and would love to stay in touch.`;
  }
  if (connectionRequest.length > 290) {
    connectionRequest = `Hi! I saw the opening on your team and wanted to connect. I'd love to stay in touch and follow your team's journey!`;
  }

  return { message, connectionRequest };
}
