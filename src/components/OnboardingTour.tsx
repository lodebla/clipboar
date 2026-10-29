import { h } from "preact";
import { useState } from "preact/hooks";
import { IconCommand, IconHistory, IconSearch, IconX } from "@tabler/icons-preact";
import { Button, Dialog } from "../../src-bex/ui/controls";
import "./OnboardingTour.css";

export interface OnboardingTourProps {
  modelValue: boolean;
  onChange?: (value: boolean) => void;
  onComplete?: () => void;
}

const STEPS = [
  {
    Icon: IconHistory,
    title: "Cronologia automatica",
    body: "Ogni copia viene salvata nella cronologia locale e sincronizzata tra popup, tooltip e background.",
  },
  {
    Icon: IconSearch,
    title: "Ricerca, categorie e fissati",
    body: "Usa ricerca fuzzy, tab, filtri e pin per trovare velocemente gli elementi importanti.",
  },
  {
    Icon: IconCommand,
    title: "Tooltip e shortcut",
    body: "Apri il tooltip sugli input, incolla dalla cronologia e personalizza scorciatoie e posizione dalle impostazioni.",
  },
];

export default function OnboardingTour({ modelValue, onChange, onComplete }: OnboardingTourProps) {
  const [activeStep, setActiveStep] = useState(0);
  const step = STEPS[activeStep];
  const StepIcon = step.Icon;

  function finish() {
    setActiveStep(0);
    onChange?.(false);
    onComplete?.();
  }

  function next() {
    if (activeStep < STEPS.length - 1) setActiveStep(activeStep + 1);
    else finish();
  }

  return (
    <Dialog open={modelValue} onClose={() => onChange?.(false)} title="Introduzione" className="onboarding-tour-dialog" modal={false}>
      <section className="onboarding-card">
        <header className="onboarding-header">
          <div className="onboarding-muted">{activeStep + 1} di {STEPS.length}</div>
          <Button type="button" variant="ghost" className="onboarding-close" aria-label="Salta introduzione" onClick={finish}>
            <IconX size={20} stroke={1.75} aria-hidden="true" />
          </Button>
        </header>
        <div className="onboarding-content">
          <div className="onboarding-visual"><StepIcon size={44} stroke={1.75} aria-hidden="true" /></div>
          <h3 className="onboarding-step-title">{step.title}</h3>
          <div className="onboarding-copy">{step.body}</div>
        </div>
        <footer className="onboarding-actions">
          <div className="onboarding-dots" aria-hidden="true">
            {STEPS.map((_, index) => <span key={index} className={index === activeStep ? "active" : undefined} />)}
          </div>
          {activeStep > 0 && <Button type="button" variant="ghost" onClick={() => setActiveStep(activeStep - 1)}>Indietro</Button>}
          <Button type="button" variant="primary" onClick={next}>{activeStep === STEPS.length - 1 ? "Fine" : "Avanti"}</Button>
        </footer>
      </section>
    </Dialog>
  );
}
