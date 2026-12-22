import type { VoiceFieldsProps } from "./types";
import { VoiceSttSection } from "./VoiceSttSection";
import { VoiceTtsSection } from "./VoiceTtsSection";
import { useVoiceFields } from "./useVoiceFields";

export function VoiceFields({
  idPrefix,
  draft,
  disabled = false,
  models,
  onChange,
  onPrepare,
  testVoice,
  testStt,
}: VoiceFieldsProps) {
  const state = useVoiceFields({ draft, disabled, models, onChange, onPrepare, testVoice, testStt });

  return (
    <>
      <VoiceTtsSection {...state} idPrefix={idPrefix} />
      <VoiceSttSection {...state} idPrefix={idPrefix} />
    </>
  );
}
