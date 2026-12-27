import { useCallback, useRef, useState } from "react";

/** Speech in and out with the browser's own engines: no key, no audio sent to Twiggy. */
export function useVoice(onHeard: (text: string) => void) {
  const Recognition = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;
  const [listening, setListening] = useState(false);
  const [problem, setProblem] = useState("");
  const current = useRef<any>(null);

  const listen = useCallback(() => {
    if (current.current) return void current.current.stop();
    speechSynthesis?.cancel();
    const r = new Recognition();
    current.current = r;
    r.lang = "en-IN";
    r.interimResults = false;
    r.onresult = (e: any) => onHeard(e.results[0][0].transcript);
    r.onerror = (e: any) => e.error !== "aborted" && setProblem(e.error === "not-allowed" ? "Allow the microphone in your browser to speak to Genie." : "I didn't hear anything. Tap the microphone and try again.");
    r.onend = () => ((current.current = null), setListening(false));
    setProblem("");
    setListening(true);
    r.start();
  }, [Recognition, onHeard]);

  const speak = useCallback((text: string) => {
    if (!("speechSynthesis" in window)) return;
    const u = new SpeechSynthesisUtterance(text.replace(/₹\s?([\d,]+)/g, "$1 rupees").replace(/ × /g, " "));
    u.lang = "en-IN";
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  }, []);
  return { supported: Boolean(Recognition), listening, problem, listen, speak };
}
