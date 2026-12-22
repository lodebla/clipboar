import { h } from "preact";
import { useId, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  IconArrowDown,
  IconArrowUp,
  IconCirclePlus,
  IconListCheck,
  IconPencil,
  IconPlus,
  IconTrash,
  IconX,
} from "@tabler/icons-preact";
import { Button, Dialog, TextField, Toggle, Tooltip } from "../../src-bex/ui/controls";
import type { CategoryRule } from "../shared/types";
import { categoryRulePatternError } from "../shared/category-rule";
import SettingsSelect from "./settings/SettingsSelect";
import "./CategoryRuleEditor.css";

export interface CategoryRuleEditorProps {
  modelValue: CategoryRule[];
  onChange?: (rules: CategoryRule[]) => void;
}

type RuleForm = Omit<CategoryRule, "id">;

const EMPTY_FORM: RuleForm = {
  name: "",
  regex: "",
  flags: "",
  targetCategory: "text",
  customCategoryName: "",
  exclusive: false,
};

const CATEGORY_OPTIONS = [
  { label: "Testo", value: "text", description: "Regola gli appunti di testo." },
  { label: "Immagine", value: "image", description: "Regola gli appunti con immagini." },
  { label: "Link", value: "link", description: "Regola gli appunti che contengono link." },
  { label: "Codice", value: "code", description: "Regola gli appunti di codice." },
  { label: "Personalizzata", value: "custom", description: "Usa un nome di categoria scelto da te." },
];

const CATEGORY_LABELS: Record<string, string> = {
  text: "Testo",
  image: "Immagine",
  link: "Link",
  code: "Codice",
};

export default function CategoryRuleEditor({ modelValue: rules, onChange }: CategoryRuleEditorProps) {
  const [showDialog, setShowDialog] = useState(false);
  const [editingRule, setEditingRule] = useState<CategoryRule | null>(null);
  const [form, setForm] = useState<RuleForm>({ ...EMPTY_FORM });
  const movedButton = useRef<HTMLButtonElement | null>(null);
  const errorId = `category-rule-error-${useId()}`;
  const patternError = useMemo(
    () => categoryRulePatternError(form.regex, form.flags),
    [form.regex, form.flags],
  );
  const isFormValid = Boolean(
    form.name.trim() && form.regex && !patternError &&
    (form.targetCategory !== "custom" || form.customCategoryName?.trim()),
  );

  useLayoutEffect(() => {
    const button = movedButton.current;
    movedButton.current = null;
    if (!button?.isConnected || (document.activeElement !== document.body && document.activeElement !== button)) return;
    const target = button.disabled
      ? button.closest(".rule-actions")?.querySelector<HTMLButtonElement>("button:not([disabled])")
      : button;
    target?.focus();
  }, [rules]);

  function updateForm<Key extends keyof RuleForm>(key: Key, value: RuleForm[Key]) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  function resetForm() {
    setForm({ ...EMPTY_FORM });
    setEditingRule(null);
  }

  function closeDialog() {
    setShowDialog(false);
    resetForm();
  }

  function openAddDialog() {
    resetForm();
    setShowDialog(true);
  }

  function editRule(rule: CategoryRule) {
    setEditingRule(rule);
    setForm({
      name: rule.name,
      regex: rule.regex,
      flags: rule.flags,
      targetCategory: rule.targetCategory,
      customCategoryName: rule.customCategoryName,
      exclusive: rule.exclusive,
    });
    setShowDialog(true);
  }

  function saveRule() {
    if (!isFormValid) return;

    const nextRule: CategoryRule = {
      ...form,
      id: editingRule?.id || crypto.randomUUID(),
    };
    onChange?.(editingRule
      ? rules.map((rule) => rule.id === editingRule.id ? nextRule : rule)
      : [...rules, nextRule]);
    closeDialog();
  }

  function moveRule(index: number, direction: number, button: HTMLButtonElement) {
    const nextIndex = index + direction;
    if (nextIndex < 0 || nextIndex >= rules.length) return;
    if (document.activeElement === button) movedButton.current = button;
    const nextRules = [...rules];
    [nextRules[index], nextRules[nextIndex]] = [nextRules[nextIndex], nextRules[index]];
    onChange?.(nextRules);
  }

  return (
    <div className="category-rule-editor rule-editor">
      <div className="editor-header">
        <span className="section-title">Regole personalizzate</span>
        {rules.length > 0 && <span className="rule-count">{rules.length}</span>}
        <Button
          type="button"
          variant={rules.length === 0 ? "primary" : "ghost"}
          className={rules.length === 0 ? "cta-button" : "add-button"}
          onClick={openAddDialog}
        >
          {rules.length === 0
            ? <IconCirclePlus size={18} stroke={1.75} aria-hidden="true" />
            : <IconPlus size={18} stroke={1.75} aria-hidden="true" />}
          {rules.length === 0 ? "Crea la tua prima regola" : "Aggiungi regola"}
        </Button>
      </div>

      {rules.length === 0 ? (
        <div className="empty-state">
          <IconListCheck className="category-rule-editor__empty-icon" size={56} stroke={1.75} aria-hidden="true" />
          <p className="empty-title">Nessuna regola personalizzata</p>
          <p className="empty-hint">
            Crea regole con espressioni regolari per organizzare automaticamente gli elementi degli appunti in schede personalizzate. Le regole vengono valutate dall’alto verso il basso. Si applica la prima corrispondenza.
          </p>
        </div>
      ) : (
        <div className="rules-list">
          {rules.map((rule, index) => (
            <div key={rule.id} className="rule-card">
              <div className="rule-priority"><span className="priority-num">{index + 1}</span></div>
              <div className="rule-body">
                <div className="rule-name">{rule.name}</div>
                <div className="rule-meta">
                  <code className="regex-code">
                    {rule.regex}{rule.flags && <span className="regex-flags">/{rule.flags}</span>}
                  </code>
                  <span className="rule-arrow">→</span>
                  <span className={`target-label${rule.targetCategory === "custom" ? " target-custom" : ""}`}>
                    {rule.targetCategory === "custom" ? rule.customCategoryName : CATEGORY_LABELS[rule.targetCategory] || rule.targetCategory}
                  </span>
                  {rule.exclusive && <span className="exclusive-badge">Esclusiva</span>}
                </div>
              </div>
              <div className="rule-actions">
                <Tooltip text="Sposta in alto">
                  <Button type="button" variant="ghost" className="category-rule-editor__icon-button" aria-label="Sposta in alto" disabled={index === 0} onClick={(event) => moveRule(index, -1, event.currentTarget)}>
                    <IconArrowUp size={17} stroke={1.75} aria-hidden="true" />
                  </Button>
                </Tooltip>
                <Tooltip text="Sposta in basso">
                  <Button type="button" variant="ghost" className="category-rule-editor__icon-button" aria-label="Sposta in basso" disabled={index === rules.length - 1} onClick={(event) => moveRule(index, 1, event.currentTarget)}>
                    <IconArrowDown size={17} stroke={1.75} aria-hidden="true" />
                  </Button>
                </Tooltip>
                <Tooltip text="Modifica regola">
                  <Button type="button" variant="ghost" className="category-rule-editor__icon-button" aria-label="Modifica regola" onClick={() => editRule(rule)}>
                    <IconPencil size={17} stroke={1.75} aria-hidden="true" />
                  </Button>
                </Tooltip>
                <Tooltip text="Elimina regola">
                  <Button type="button" variant="ghost" className="category-rule-editor__icon-button category-rule-editor__delete-button" aria-label="Elimina regola" onClick={() => onChange?.(rules.filter((candidate) => candidate.id !== rule.id))}>
                    <IconTrash size={17} stroke={1.75} aria-hidden="true" />
                  </Button>
                </Tooltip>
              </div>
            </div>
          ))}
        </div>
      )}

      <Dialog open={showDialog} onClose={closeDialog} persistent title={editingRule ? "Modifica regola" : "Nuova regola"} className="category-rule-editor__modal">
        <form
          className="category-rule-editor__dialog dialog-card"
          onSubmit={(event) => { event.preventDefault(); saveRule(); }}
        >
          <div className="dialog-body">
            <div className="form-field">
              <TextField label="Nome della regola" placeholder="es. Messaggi di errore" value={form.name} onValueChange={(value) => updateForm("name", value)} autoFocus />
            </div>
            <div className="form-field">
              <TextField
                label="Espressione regolare"
                placeholder="es. ^ERRORE:"
                value={form.regex}
                onValueChange={(value) => updateForm("regex", value)}
                aria-invalid={patternError === "regex" ? "true" : undefined}
                aria-describedby={patternError === "regex" ? errorId : undefined}
              />
              {patternError === "regex" && <p id={errorId} className="category-rule-editor__error" role="alert">Espressione regolare non valida.</p>}
            </div>
            <div className="form-field">
              <TextField
                label="Modificatori"
                placeholder="es. i (ignora maiuscole/minuscole), g (globale)"
                value={form.flags}
                onValueChange={(value) => updateForm("flags", value)}
                aria-invalid={patternError === "flags" ? "true" : undefined}
                aria-describedby={patternError === "flags" ? errorId : undefined}
              />
              {patternError === "flags" && <p id={errorId} className="category-rule-editor__error" role="alert">Modificatori non validi. Usa d, g, i, m, s, u o y senza ripetizioni.</p>}
            </div>
            <div className="form-field">
              <SettingsSelect modelValue={form.targetCategory} options={CATEGORY_OPTIONS} label="Categoria di destinazione" onChange={(value) => updateForm("targetCategory", value as CategoryRule["targetCategory"])} />
            </div>
            {form.targetCategory === "custom" && (
              <div className="form-field">
                <TextField label="Nome della categoria personalizzata" placeholder="es. Transazioni" value={form.customCategoryName ?? ""} onValueChange={(value) => updateForm("customCategoryName", value)} />
              </div>
            )}
            <div className="form-field form-field-toggle">
              <Toggle checked={form.exclusive} onChange={(value) => updateForm("exclusive", value)} label="Esclusiva: gli elementi corrispondenti non appariranno nella scheda «Tutte»" />
            </div>
          </div>
          <footer className="dialog-footer">
            <Button type="button" variant="ghost" onClick={closeDialog}>Annulla</Button>
            <Button type="submit" variant="primary" disabled={!isFormValid}>Salva regola</Button>
          </footer>
          <div className="dialog-header">
            <Button type="button" variant="ghost" className="category-rule-editor__icon-button" aria-label="Chiudi" onClick={closeDialog}>
              <IconX size={18} stroke={1.75} aria-hidden="true" />
            </Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}
