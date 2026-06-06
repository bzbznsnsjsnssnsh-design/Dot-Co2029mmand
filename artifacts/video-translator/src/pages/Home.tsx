import React, { useState, useRef, useEffect, useCallback } from 'react';
import YouTube from 'react-youtube';
import { Play, Square, Youtube, Volume2, Loader2, CheckCircle2, Cookie, ChevronDown, ChevronUp, Trash2, Globe, Gauge, ChevronLeft, ChevronRight, ShieldCheck, ShieldX, ShieldAlert } from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';

import { useToast } from '@/hooks/use-toast';
import { useGetTtsModels } from '@workspace/api-client-react';
import { useYoutubeUrl } from '@/hooks/use-youtube-url';
import { PipelineBar } from '@/components/pipeline-bar';

import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Textarea } from '@/components/ui/textarea';
import { Slider } from '@/components/ui/slider';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

const SEGMENT = 60;
const POLL_MS = 800;
const MAX_RETRIES = 2;

type TranslationEngine = 'openai' | 'google' | 'pollinations';

interface SegJob {
  jobId: string;
  status: 'processing' | 'completed' | 'failed';
  audioUrl: string | null;
  suggestedRate: number;
  videoSlowdown: number;
  progress: string;
  translation?: string;
}

interface CookieStatus {
  status: 'working' | 'expired' | 'invalid' | 'incomplete' | 'unchecked';
  hasPSID: boolean;
  hasPSIDTS: boolean;
  hasYouTube: boolean;
  hasGemini: boolean;
  message: string;
}

interface GeminiValidation {
  valid: boolean;
  message: string;
  hasPSID?: boolean;
  hasPSIDTS?: boolean;
  testResponse?: string;
  error?: string;
}

function fmt(s: number) {
  const m = Math.floor(s / 60);
  const ss = Math.floor(s % 60);
  return `${m}:${String(ss).padStart(2, '0')}`;
}

function segLabel(k: number) { return `${fmt(k)} – ${fmt(k + SEGMENT)}`; }

async function postProcess(videoUrl: string, startTime: number, voice: string, translationEngine: TranslationEngine, forceAudioExtraction: boolean) {
  const r = await fetch('/api/translate/process', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ videoUrl, startTime, voice, translationEngine, forceAudioExtraction }),
  });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || 'فشل الطلب');
  return d.jobId as string;
}

async function fetchStatus(jobId: string) {
  const r = await fetch(`/api/translate/status/${jobId}`);
  return r.json();
}

async function fetchCookieStatus(): Promise<CookieStatus> {
  try {
    const r = await fetch('/api/translate/cookies/status');
    return await r.json();
  } catch {
    return { status: 'invalid', hasPSID: false, hasPSIDTS: false, hasYouTube: false, hasGemini: false, message: 'فشل الاتصال' };
  }
}

async function postCookies(content: string): Promise<{ success: boolean; message: string; status?: CookieStatus }> {
  const r = await fetch('/api/translate/cookies', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cookies: content }),
  });
  const d = await r.json();
  if (!r.ok) return { success: false, message: d.error || 'فشل الحفظ' };
  return { success: true, message: d.message, status: d.status };
}

async function validateCookies(): Promise<GeminiValidation> {
  try {
    const r = await fetch('/api/translate/cookies/validate', { method: 'POST' });
    return await r.json();
  } catch {
    return { valid: false, message: 'فشل الاتصال بالخادم' };
  }
}

async function deleteCookiesReq() {
  await fetch('/api/translate/cookies', { method: 'DELETE' });
}

const TRANSLATION_ENGINES = [
  { value: 'openai' as TranslationEngine, label: 'Gemini AI', description: 'عبر كوكيز Google' },
];

export default function Home() {
  const { toast } = useToast();
  const { url, setUrl, videoId, isValid } = useYoutubeUrl();

  const ytRef = useRef<any>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const jobsRef = useRef<Map<number, SegJob>>(new Map());
  const activeSegRef = useRef<number>(-1);
  const isRunningRef = useRef(false);
  const stopRequestedRef = useRef(false);
  const playingSegRef = useRef<number>(-1);
  const finishedSegRef = useRef<number>(-1);
  const waitingRef = useRef(false);
  const kickCountRef = useRef<Map<number, number>>(new Map());
  const lastRetryRef = useRef<Map<number, number>>(new Map());
  const saveDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [jobs, setJobs] = useState<Map<number, SegJob>>(new Map());
  const [activeSeg, setActiveSeg] = useState<number>(-1);
  const [processingProgress, setProcessingProgress] = useState('');
  const [isRunning, setIsRunning] = useState(false);
  const [ytReady, setYtReady] = useState(false);
  const [duration, setDuration] = useState(0);
  const [selectedVoice, setSelectedVoice] = useState('');
  const [selectedEngine] = useState<TranslationEngine>('openai');
  const [hasStarted, setHasStarted] = useState(false);
  const [isWaitingForProcess, setIsWaitingForProcess] = useState(false);
  const [manualSpeed, setManualSpeed] = useState<number>(1.0);
  const [forceAudioExtraction, setForceAudioExtraction] = useState(false);
  const [currentSentence, setCurrentSentence] = useState('');

  // Cookies panel state
  const [showCookies, setShowCookies] = useState(false);
  const [cookieText, setCookieText] = useState('');
  const [cookieStatus, setCookieStatus] = useState<CookieStatus | null>(null);
  const [cookieSaving, setCookieSaving] = useState(false);
  const [geminiValidation, setGeminiValidation] = useState<GeminiValidation | null>(null);
  const [geminiChecking, setGeminiChecking] = useState(false);

  const { data: modelsData } = useGetTtsModels();

  useEffect(() => {
    fetchCookieStatus().then(setCookieStatus);
  }, []);

  useEffect(() => {
    if (modelsData?.voices?.length && !selectedVoice) {
      setSelectedVoice(modelsData.voices[0].id);
    }
  }, [modelsData, selectedVoice]);

  useEffect(() => {
    if (audioRef.current) audioRef.current.playbackRate = manualSpeed;
  }, [manualSpeed]);

  const syncJobs = useCallback(() => setJobs(new Map(jobsRef.current)), []);

  const pollJob = useCallback(async (seg: number, jobId: string) => {
    while (true) {
      await new Promise(r => setTimeout(r, POLL_MS));
      try {
        const status = await fetchStatus(jobId);
        jobsRef.current.set(seg, {
          jobId, status: status.status, audioUrl: status.audioUrl,
          suggestedRate: status.suggestedRate ?? 1.0,
          videoSlowdown: status.videoSlowdown ?? 1.0,
          progress: status.progress, translation: status.translation,
        });
        syncJobs();
        if (seg === activeSegRef.current) setProcessingProgress(status.progress || '');
        if (status.status === 'completed' || status.status === 'failed') break;
      } catch { break; }
    }
  }, [syncJobs]);

  const startSegJob = useCallback(async (seg: number, force = false) => {
    const count = kickCountRef.current.get(seg) ?? 0;
    if (!force && count > 0) return;
    if (count >= MAX_RETRIES + 1) return;
    kickCountRef.current.set(seg, count + 1);
    lastRetryRef.current.set(seg, Date.now());
    jobsRef.current.set(seg, { jobId: '', status: 'processing', audioUrl: null, suggestedRate: 1.0, videoSlowdown: 1.0, progress: '⏳ جاري التحضير...' });
    syncJobs();
    try {
      const jobId = await postProcess(url, seg, selectedVoice, selectedEngine, forceAudioExtraction);
      const entry = jobsRef.current.get(seg);
      if (entry) { entry.jobId = jobId; jobsRef.current.set(seg, entry); }
      pollJob(seg, jobId);
    } catch {
      jobsRef.current.set(seg, { jobId: '', status: 'failed', audioUrl: null, suggestedRate: 1.0, videoSlowdown: 1.0, progress: '❌ فشل الاتصال بالخادم' });
      syncJobs();
    }
  }, [url, selectedVoice, selectedEngine, forceAudioExtraction, pollJob, syncJobs]);

  const playAudioForSeg = useCallback((seg: number, job: SegJob) => {
    if (!audioRef.current || !job.audioUrl) return;
    if (playingSegRef.current === seg || finishedSegRef.current === seg) return;
    playingSegRef.current = seg;
    const audio = audioRef.current;
    audio.playbackRate = manualSpeed;
    setCurrentSentence(job.translation || '');

    // Pre-buffer next segment audio to eliminate gap on transition
    const nextSeg = seg + SEGMENT;
    const nextJob = jobsRef.current.get(nextSeg);
    if (nextJob?.status === 'completed' && nextJob.audioUrl) {
      const preload = new Audio(nextJob.audioUrl);
      preload.preload = 'auto';
      preload.load();
    }

    audio.onended = () => {
      finishedSegRef.current = seg;
      setCurrentSentence('');
      if (ytRef.current) ytRef.current.setPlaybackRate(1.0);
      // Immediately trigger next segment without waiting for the poll loop
      if (isRunningRef.current) {
        const next = jobsRef.current.get(seg + SEGMENT);
        if (next?.status === 'completed' && next.audioUrl) {
          setTimeout(() => {
            const latest = jobsRef.current.get(seg + SEGMENT);
            if (latest?.status === 'completed' && latest.audioUrl) {
              playingSegRef.current = -1;
              const nextAudio = audioRef.current;
              if (!nextAudio) return;
              nextAudio.playbackRate = manualSpeed;
              setCurrentSentence(latest.translation || '');
              if (ytRef.current && latest.videoSlowdown && latest.videoSlowdown > 1.0) {
                ytRef.current.setPlaybackRate(Math.max(0.25, 1.0 / latest.videoSlowdown));
              } else if (ytRef.current) { ytRef.current.setPlaybackRate(1.0); }
              playingSegRef.current = seg + SEGMENT;
              nextAudio.src = latest.audioUrl;
              nextAudio.play().catch(() => {});
            }
          }, 0);
        }
      }
    };

    if (ytRef.current && job.videoSlowdown && job.videoSlowdown > 1.0) {
      ytRef.current.setPlaybackRate(Math.max(0.25, 1.0 / job.videoSlowdown));
    } else if (ytRef.current) { ytRef.current.setPlaybackRate(1.0); }
    audio.src = job.audioUrl;
    audio.play().catch(() => {});
  }, [manualSpeed]);

  const seekToSegment = (offset: number) => {
    if (!ytRef.current) return;
    const currentTime = ytRef.current.getCurrentTime();
    const newTime = Math.max(0, Math.floor(currentTime / SEGMENT) * SEGMENT + (offset * SEGMENT));
    playingSegRef.current = -1; finishedSegRef.current = -1;
    if (audioRef.current) audioRef.current.pause();
    ytRef.current.seekTo(newTime, true);
  };

  const startTranslation = useCallback(async () => {
    if (!ytRef.current || !isValid || !selectedVoice) return;
    stopRequestedRef.current = false; isRunningRef.current = true; waitingRef.current = false;
    setIsRunning(true); setHasStarted(true); setIsWaitingForProcess(false);
    jobsRef.current.clear(); kickCountRef.current.clear(); lastRetryRef.current.clear(); syncJobs();
    const dur = ytRef.current.getDuration() || duration;
    const runLoop = async () => {
      while (!stopRequestedRef.current) {
        const currentTime = ytRef.current?.getCurrentTime() ?? 0;
        const seg = Math.floor(currentTime / SEGMENT) * SEGMENT;
        if (seg !== activeSegRef.current) { activeSegRef.current = seg; setActiveSeg(seg); setProcessingProgress(''); }
        const currentJob = jobsRef.current.get(seg);
        if (!currentJob) { startSegJob(seg); }
        else if (currentJob.status === 'failed') {
          const count = kickCountRef.current.get(seg) ?? 0;
          const lastRetry = lastRetryRef.current.get(seg) ?? 0;
          if (count <= MAX_RETRIES && Date.now() - lastRetry > 5000) startSegJob(seg, true);
        }
        const nextSeg = seg + SEGMENT;
        if (nextSeg < dur && !kickCountRef.current.has(nextSeg)) startSegJob(nextSeg);
        const freshJob = jobsRef.current.get(seg);
        if (!freshJob || freshJob.status === 'processing') {
          if (!waitingRef.current) { waitingRef.current = true; setIsWaitingForProcess(true); ytRef.current?.pauseVideo(); }
          if (freshJob?.progress) setProcessingProgress(freshJob.progress);
        } else if (freshJob.status === 'completed') {
          if (waitingRef.current) { waitingRef.current = false; setIsWaitingForProcess(false); ytRef.current?.playVideo(); }
          playAudioForSeg(seg, freshJob);
        } else if (freshJob.status === 'failed') {
          const count = kickCountRef.current.get(seg) ?? 0;
          if (count > MAX_RETRIES && waitingRef.current) { waitingRef.current = false; setIsWaitingForProcess(false); ytRef.current?.playVideo(); }
        }
        await new Promise(r => setTimeout(r, 100));
      }
      isRunningRef.current = false; setIsRunning(false); setIsWaitingForProcess(false); waitingRef.current = false;
    };
    runLoop();
  }, [isValid, selectedVoice, url, duration, syncJobs, startSegJob, playAudioForSeg]);

  const stopTranslation = useCallback(() => {
    stopRequestedRef.current = true; isRunningRef.current = false; waitingRef.current = false;
    setIsRunning(false); setIsWaitingForProcess(false);
    if (ytRef.current) ytRef.current.pauseVideo();
    if (audioRef.current) audioRef.current.pause();
    activeSegRef.current = -1; setActiveSeg(-1);
  }, []);

  // Auto-save cookies when pasted
  const handleCookieChange = (text: string) => {
    setCookieText(text);
    setGeminiValidation(null);
    if (saveDebounceRef.current) clearTimeout(saveDebounceRef.current);
    if (text.trim().length < 20) return;

    saveDebounceRef.current = setTimeout(async () => {
      setCookieSaving(true);
      const result = await postCookies(text.trim());
      setCookieSaving(false);
      if (result.success) {
        if (result.status) setCookieStatus(result.status);
        setCookieText('');
        toast({ title: 'تم حفظ الكوكيز ✅' });
        // Auto-validate Gemini
        setGeminiChecking(true);
        const validation = await validateCookies();
        setGeminiChecking(false);
        setGeminiValidation(validation);
      } else {
        toast({ title: 'خطأ', description: result.message, variant: 'destructive' });
      }
    }, 800);
  };

  const handleValidateNow = async () => {
    setGeminiChecking(true);
    setGeminiValidation(null);
    const validation = await validateCookies();
    setGeminiChecking(false);
    setGeminiValidation(validation);
  };

  const handleDeleteCookies = async () => {
    await deleteCookiesReq();
    setCookieStatus(null);
    setGeminiValidation(null);
    setCookieText('');
    toast({ title: 'تم حذف الكوكيز' });
  };

  const hasSavedCookies = cookieStatus && cookieStatus.status !== 'invalid' && cookieStatus.hasPSID;

  const activeJob = activeSeg >= 0 ? jobs.get(activeSeg) : undefined;

  const CookieStatusIcon = () => {
    if (!hasSavedCookies) return <ShieldX className="w-4 h-4 text-red-400" />;
    if (geminiValidation?.valid) return <ShieldCheck className="w-4 h-4 text-emerald-400" />;
    if (geminiValidation && !geminiValidation.valid) return <ShieldX className="w-4 h-4 text-red-400" />;
    return <ShieldAlert className="w-4 h-4 text-amber-400" />;
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 p-4 md:p-6 flex flex-col items-center" dir="rtl">
      <div className="w-full max-w-2xl space-y-4">

        {/* Header */}
        <div className="text-center pt-4 pb-2">
          <div className="flex items-center justify-center gap-2 mb-1">
            <Youtube className="w-6 h-6 text-red-500" />
            <h1 className="text-2xl font-bold text-white">مترجم الفيديو</h1>
          </div>
          <p className="text-slate-400 text-sm">ترجمة فورية لمقاطع يوتيوب إلى العربية عبر Gemini AI</p>
        </div>

        {/* Settings Card */}
        <Card className="bg-slate-900/50 border-slate-800/60 p-4 space-y-3">
          <div className="space-y-2">
            <label className="text-xs text-slate-400 font-medium">رابط يوتيوب</label>
            <Input
              placeholder="https://youtube.com/watch?v=..."
              value={url}
              onChange={e => setUrl(e.target.value)}
              className="bg-slate-800 border-slate-700 text-slate-100 placeholder:text-slate-500 text-left"
              dir="ltr"
            />
          </div>

          {/* Transcription Mode */}
          <div className="space-y-2">
            <label className="text-xs text-slate-400 font-medium flex items-center gap-1.5">
              <Volume2 className="w-3.5 h-3.5" />
              طريقة التعرف على النص
            </label>
            <div className="grid grid-cols-2 gap-2">
              {[
                { val: false, label: '⚡ ترجمات يوتيوب', sub: 'سريع (~25 ثانية)', color: 'emerald' },
                { val: true, label: '🎙️ استخراج الصوت', sub: 'أدق (~60 ثانية)', color: 'amber' },
              ].map(({ val, label, sub, color }) => (
                <button key={String(val)} onClick={() => !isRunning && setForceAudioExtraction(val)} disabled={isRunning}
                  className={`p-2.5 rounded-lg border text-right transition-all text-xs ${forceAudioExtraction === val
                    ? `border-${color}-500 bg-${color}-500/10 text-${color}-300`
                    : 'border-slate-700 bg-slate-800/50 text-slate-400 hover:border-slate-600'
                  } ${isRunning ? 'opacity-50 cursor-not-allowed' : ''}`}>
                  <div className="font-medium mb-0.5">{label}</div>
                  <div className="text-[10px] leading-tight opacity-70">{sub}</div>
                </button>
              ))}
            </div>
          </div>

          {/* Voice Selection */}
          <div className="space-y-2">
            <label className="text-xs text-slate-400 font-medium">الصوت العربي</label>
            <Select value={selectedVoice} onValueChange={setSelectedVoice}>
              <SelectTrigger className="bg-slate-800 border-slate-700 text-slate-100">
                <SelectValue placeholder="اختر الصوت..." />
              </SelectTrigger>
              <SelectContent className="bg-slate-800 border-slate-700">
                {modelsData?.voices?.map(v => (
                  <SelectItem key={v.id} value={v.id} className="text-slate-100 focus:bg-slate-700">{v.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </Card>

        {/* YouTube Player */}
        {isValid && (
          <Card className="bg-slate-900/50 border-slate-800/60 overflow-hidden">
            <div className="relative w-full" style={{ paddingBottom: '56.25%' }}>
              <div className="absolute inset-0">
                <YouTube
                  videoId={videoId!}
                  onReady={e => { ytRef.current = e.target; setYtReady(true); const d = e.target.getDuration(); if (d > 0) setDuration(d); }}
                  onStateChange={e => {
                    const YT = (window as any).YT;
                    if (!YT) return;
                    if (e.data === YT.PlayerState.ENDED) { if (audioRef.current) audioRef.current.pause(); }
                    else if (e.data === YT.PlayerState.PAUSED) { if (audioRef.current && !audioRef.current.paused) audioRef.current.pause(); }
                    else if (e.data === YT.PlayerState.PLAYING) { if (audioRef.current?.src && audioRef.current.paused && !audioRef.current.ended) audioRef.current.play().catch(() => {}); }
                  }}
                  opts={{ width: '100%', height: '100%', playerVars: { autoplay: 0, controls: 1, rel: 0 } }}
                  className="w-full h-full"
                />
              </div>
              <AnimatePresence>
                {isWaitingForProcess && (
                  <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                    className="absolute inset-0 flex flex-col items-center justify-center bg-black/80 backdrop-blur-sm z-10">
                    <div className="flex flex-col items-center gap-3 text-center px-6">
                      <div className="relative">
                        <div className="w-14 h-14 rounded-full border-4 border-violet-500/30 border-t-violet-500 animate-spin" />
                        <Volume2 className="w-5 h-5 text-violet-400 absolute inset-0 m-auto" />
                      </div>
                      <div>
                        <p className="text-white font-semibold text-base">جاري معالجة الفيديو</p>
                        <p className="text-slate-300 text-sm mt-1">{processingProgress || 'يتم تحضير الترجمة العربية...'}</p>
                        <p className="text-slate-500 text-xs mt-1">سيبدأ الفيديو تلقائياً بعد الانتهاء</p>
                      </div>
                      <div className="flex gap-1.5">
                        {[0, 1, 2].map(i => (
                          <motion.div key={i} className="w-2 h-2 rounded-full bg-violet-500"
                            animate={{ scale: [1, 1.5, 1], opacity: [0.5, 1, 0.5] }}
                            transition={{ duration: 1.2, repeat: Infinity, delay: i * 0.2 }} />
                        ))}
                      </div>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            <AnimatePresence>
              {isRunning && currentSentence && (
                <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}
                  className="px-4 py-3 bg-black/70 border-t border-white/10">
                  <p className="text-white text-center text-base font-medium leading-relaxed">{currentSentence}</p>
                  <div className="flex justify-center gap-4 mt-2">
                    <Button size="sm" variant="ghost" onClick={() => seekToSegment(-1)} className="text-slate-300 hover:text-white hover:bg-white/10">
                      <ChevronRight className="w-4 h-4 ml-1" />السابق
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => seekToSegment(1)} className="text-slate-300 hover:text-white hover:bg-white/10">
                      التالي<ChevronLeft className="w-4 h-4 mr-1" />
                    </Button>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            {isRunning && (
              <div className="px-4 py-3 bg-slate-900/80 border-t border-slate-800/50">
                <div className="flex items-center gap-3">
                  <div className="flex items-center gap-1.5 text-xs text-slate-400 shrink-0">
                    <Gauge className="w-3.5 h-3.5" /><span>سرعة الصوت</span>
                  </div>
                  <div className="flex-1 min-w-[80px]">
                    <Slider value={[manualSpeed]} min={1.0} max={20.0} step={0.1}
                      onValueChange={([v]) => setManualSpeed(Math.round(v * 10) / 10)} className="w-full" />
                  </div>
                  <span className="text-xs font-mono text-violet-400 w-12 text-left shrink-0">{manualSpeed.toFixed(1)}x</span>
                </div>
              </div>
            )}
          </Card>
        )}

        <audio ref={audioRef} className="hidden" />

        {/* Control Button */}
        {isValid && ytReady && (
          <div className="flex gap-3">
            {!isRunning ? (
              <Button onClick={startTranslation} disabled={!selectedVoice || !hasSavedCookies}
                className="flex-1 bg-violet-600 hover:bg-violet-500 text-white gap-2 h-11 disabled:opacity-50">
                <Play className="w-4 h-4" />
                {!hasSavedCookies ? 'أضف كوكيز Gemini أولاً' : 'شغّل مع الترجمة العربية'}
              </Button>
            ) : (
              <Button onClick={stopTranslation} variant="destructive" className="flex-1 gap-2 h-11">
                <Square className="w-4 h-4" />إيقاف الترجمة
              </Button>
            )}
          </div>
        )}

        {hasStarted && activeSeg >= 0 && isWaitingForProcess && (
          <PipelineBar isVisible={true} progressText={processingProgress} segmentLabel={segLabel(activeSeg)} done={activeJob?.status === 'completed'} />
        )}

        {jobs.size > 0 && (
          <Card className="bg-slate-900/30 border-slate-800/40 p-4">
            <h3 className="text-sm font-medium text-slate-400 mb-3">المقاطع ({jobs.size} مقطع)</h3>
            <div className="space-y-1.5 max-h-52 overflow-y-auto">
              {[...jobs.entries()].sort(([a], [b]) => a - b).map(([k, j]) => (
                <div key={k} className={`flex items-center justify-between px-3 py-1.5 rounded-lg text-sm transition-colors ${
                  k === activeSeg ? 'bg-violet-900/30 border border-violet-700/40'
                  : j.status === 'completed' ? 'bg-emerald-900/20 border border-emerald-800/30'
                  : j.status === 'failed' ? 'bg-red-900/20 border border-red-800/30'
                  : 'bg-slate-800/50 border border-slate-700/30'}`}>
                  <span className="font-mono text-slate-300 text-xs">{segLabel(k)}</span>
                  <div className="flex items-center gap-2">
                    {j.status === 'completed' && j.suggestedRate !== 1.0 && <span className="text-xs text-indigo-400">{j.suggestedRate.toFixed(2)}x</span>}
                    {k === activeSeg && j.status === 'processing' && <Loader2 className="w-3 h-3 text-violet-400 animate-spin" />}
                    <span className={`text-xs ${j.status === 'completed' ? 'text-emerald-400' : j.status === 'failed' ? 'text-red-400' : 'text-yellow-400'}`}>
                      {j.status === 'completed' ? '✅' : j.status === 'failed' ? '❌' : '⏳'}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </Card>
        )}

        {/* ─── Cookies Panel ─────────────────────────────────────────────────── */}
        <Card className="bg-slate-900/30 border-slate-800/40">
          <button onClick={() => setShowCookies(!showCookies)}
            className="w-full flex items-center justify-between px-4 py-3 text-sm text-slate-400 hover:text-slate-300 transition-colors">
            <div className="flex items-center gap-2 flex-wrap">
              <CookieStatusIcon />
              <span className="text-slate-300 font-medium">كوكيز Gemini</span>
              {hasSavedCookies && !geminiValidation && !geminiChecking && (
                <span className="text-xs px-2 py-0.5 rounded-full bg-amber-900/30 text-amber-400">محفوظة — لم يتم التحقق</span>
              )}
              {geminiChecking && (
                <span className="text-xs px-2 py-0.5 rounded-full bg-slate-700/50 text-slate-400 flex items-center gap-1">
                  <Loader2 className="w-3 h-3 animate-spin" />جاري تحليل الكوكيز...
                </span>
              )}
              {geminiValidation?.valid && (
                <span className="text-xs px-2 py-0.5 rounded-full bg-emerald-900/30 text-emerald-400">{geminiValidation.message}</span>
              )}
              {geminiValidation && !geminiValidation.valid && (
                <span className="text-xs px-2 py-0.5 rounded-full bg-red-900/30 text-red-400">{geminiValidation.message}</span>
              )}
              {!hasSavedCookies && (
                <span className="text-xs px-2 py-0.5 rounded-full bg-red-900/30 text-red-400">لا توجد كوكيز</span>
              )}
            </div>
            {showCookies ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
          </button>

          <AnimatePresence>
            {showCookies && (
              <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} className="overflow-hidden">
                <div className="px-4 pb-4 space-y-3 border-t border-slate-800/50 pt-3">

                  <p className="text-xs text-slate-500 leading-relaxed">
                    الصق كوكيز حساب Google بصيغة Netscape. يتم الحفظ والتحليل <strong className="text-slate-400">تلقائياً</strong> فور اللصق.
                  </p>

                  {/* Status Details */}
                  {hasSavedCookies && cookieStatus && (
                    <div className="bg-slate-800/40 rounded-lg p-3 space-y-1.5 text-xs">
                      <div className="flex items-center justify-between text-slate-400">
                        <span>حالة الكوكيز المحفوظة</span>
                        <span className={`font-medium ${cookieStatus.status === 'expired' ? 'text-amber-400' : 'text-emerald-400'}`}>
                          {cookieStatus.message}
                        </span>
                      </div>
                      <div className="flex gap-3 flex-wrap">
                        <span className={cookieStatus.hasPSID ? 'text-emerald-500' : 'text-red-500'}>
                          {cookieStatus.hasPSID ? '✓' : '✗'} __Secure-1PSID
                        </span>
                        <span className={cookieStatus.hasPSIDTS ? 'text-emerald-500' : 'text-slate-600'}>
                          {cookieStatus.hasPSIDTS ? '✓' : '–'} __Secure-1PSIDTS
                        </span>
                        <span className={cookieStatus.hasGemini ? 'text-emerald-500' : 'text-slate-600'}>
                          {cookieStatus.hasGemini ? '✓' : '–'} Gemini
                        </span>
                        <span className={cookieStatus.hasYouTube ? 'text-emerald-500' : 'text-slate-600'}>
                          {cookieStatus.hasYouTube ? '✓' : '–'} يوتيوب
                        </span>
                      </div>
                      {geminiValidation?.testResponse && (
                        <div className="text-emerald-400 mt-1">
                          اختبار Gemini: &ldquo;{geminiValidation.testResponse}&rdquo;
                        </div>
                      )}
                    </div>
                  )}

                  {/* Textarea */}
                  <div className="relative">
                    <Textarea
                      placeholder="# Netscape HTTP Cookie File&#10;.google.com  TRUE    /       TRUE    ...&#10;&#10;الصق الكوكيز هنا — يحفظ ويحلل تلقائياً"
                      value={cookieText}
                      onChange={e => handleCookieChange(e.target.value)}
                      className="bg-slate-800 border-slate-700 text-slate-300 text-xs font-mono h-32 resize-none"
                      dir="ltr"
                    />
                    {cookieSaving && (
                      <div className="absolute inset-0 bg-slate-800/80 rounded-md flex items-center justify-center gap-2 text-sm text-slate-300">
                        <Loader2 className="w-4 h-4 animate-spin text-violet-400" />
                        جاري الحفظ والتحليل...
                      </div>
                    )}
                  </div>

                  {/* Actions */}
                  <div className="flex gap-2 flex-wrap">
                    {hasSavedCookies && !geminiChecking && (
                      <Button size="sm" variant="outline"
                        onClick={handleValidateNow}
                        className="border-violet-700/50 text-violet-300 hover:bg-violet-900/20 gap-1.5">
                        <ShieldCheck className="w-3.5 h-3.5" />
                        تحقق من Gemini الآن
                      </Button>
                    )}
                    {geminiChecking && (
                      <Button size="sm" variant="outline" disabled className="border-slate-700 text-slate-500 gap-1.5">
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />جاري التحليل...
                      </Button>
                    )}
                    {hasSavedCookies && (
                      <Button size="sm" variant="destructive" onClick={handleDeleteCookies} className="gap-1.5">
                        <Trash2 className="w-3.5 h-3.5" />حذف الكوكيز
                      </Button>
                    )}
                  </div>

                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </Card>

        {/* Info */}
        {!isValid && (
          <Card className="bg-slate-900/30 border-slate-800/40 p-4">
            <h3 className="text-sm font-semibold text-slate-300 mb-2">كيفية الاستخدام</h3>
            <ol className="space-y-1 text-xs text-slate-500 list-decimal list-inside">
              <li>افتح قسم "كوكيز Gemini" أدناه والصق كوكيز حساب Google</li>
              <li>سيتم الحفظ والتحقق تلقائياً</li>
              <li>أدخل رابط يوتيوب واختر الصوت العربي</li>
              <li>اضغط "شغّل مع الترجمة العربية"</li>
            </ol>
          </Card>
        )}

      </div>
    </div>
  );
}
