import PromptVariablesModal from 'components/RequestPane/PromptVariables/PromptVariablesModal';
import { createContext, useCallback, useState } from 'react';

interface PromptVariablesContextValue {
  prompt: (prompts: string[]) => Promise<Record<string, string>>;
}

interface PromptModalState {
  open: boolean;
  prompts: string[];
  resolve: ((values: Record<string, string>) => void) | null;
  reject: ((reason: unknown) => void) | null;
}

const PromptVariablesContext = createContext<PromptVariablesContextValue | null>(null);

export function PromptVariablesProvider({
  children
}: any) {
  const [modalState, setModalState] = useState<PromptModalState>({ open: false, prompts: [], resolve: null, reject: null });

  const prompt = useCallback((prompts: string[]) => {
    return new Promise<Record<string, string>>((resolve, reject) => {
      setModalState({ open: true, prompts, resolve, reject });
    });
  }, []);

  // Expose globally for non-component code (e.g., Redux thunks)
  if (typeof window !== 'undefined') {
    (window as any).promptForVariables = async (prompts: any) => {
      try {
        return await prompt(prompts);
      } catch (err) {
        if (err !== 'cancelled') console.error('window.promptForVariables encountered an error:', err);
        throw err;
      }
    };
  }

  const handleSubmit = (values: any) => {
    modalState.resolve?.(values);
    setModalState({ open: false, prompts: [], resolve: null, reject: null });
  };

  const handleCancel = () => {
    modalState.reject?.('cancelled');
    setModalState({ open: false, prompts: [], resolve: null, reject: null });
  };

  return (
    <PromptVariablesContext.Provider value={{ prompt: prompt as (prompts: string[]) => Promise<Record<string, string>> }}>
      {children}
      {modalState.open && (
        <PromptVariablesModal
          title="Input Required"
          prompts={modalState.prompts}
          onSubmit={handleSubmit}
          onCancel={handleCancel}
        />
      )}
    </PromptVariablesContext.Provider>
  );
}

export default PromptVariablesProvider;
