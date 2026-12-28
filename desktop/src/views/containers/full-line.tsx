// The browser has hardly any room for more programs: one line below the list, before something cannot start.

import { fullInShort, fullWords, type Fullness } from '../../model/fullness.ts';
import { Button } from '../../ui/button.tsx';
import { FootLine } from './foot-line.tsx';

export const FullLine = ({ fullness, onShow }: { fullness: Fullness; onShow(): void }) => (
  <FootLine label="Room for programs" icon="warning" isWarning text={fullInShort(fullness)} whole={fullWords(fullness)}>
    {!fullness.isLost && (
      <Button link onClick={onShow}>
        Sort by Programs
      </Button>
    )}
  </FootLine>
);
