import { useCallback, useState } from 'react';
import CountryPicker from '../components/CountryPicker';
import PrivacyPanel from '../components/PrivacyPanel';
import TownBrowser from '../components/TownBrowser';
import { Globe, Map } from 'lucide-react';
import { Card } from '../components/ui';
import SettingsSummary from '../components/SettingsSummary';
import QualityPanel from '../components/QualityPanel';
import ThemePanel from '../components/ThemePanel';

/**
 * Settings — the things you set once and rarely revisit.
 *
 * These three panels used to live on Coverage. Search setup moved to New
 * Search, which left country, data protection and market maintenance without
 * a home. They are all "configure it and forget it", which is a different
 * rhythm from the daily work, so they get their own tab rather than sitting
 * under a search form.
 */
export default function Settings({ isAdmin }: { isAdmin: boolean }) {
  // Bumped when the country changes, to force the town list to reload — the
  // labels and region names it shows are country-dependent.
  const [version, setVersion] = useState(0);
  const bump = useCallback(() => setVersion((v) => v + 1), []);

  return (
    <div className="space-y-6">
      {/* The shell's header already carries the page title and its subtitle.
          Repeating them here was the clutter this rebuild removed elsewhere;
          the heading stays for screen readers, which navigate by them. */}
      <h1 className="sr-only">Settings</h1>

      {/* The headline state, before the forms that change it. Every other tab
          opens with its numbers; this one opening with a fieldset was the
          odd one out. `version` also reloads it when a panel below saves. */}
      <SettingsSummary version={version} />

      {/* First, because it is the thing being demonstrated. */}
      <ThemePanel />

      <Card icon={<Globe size={18} aria-hidden />} tint="mint"
            title="Country"
            subtitle="Which country searches run in, and the words used for each trade there.">
        <CountryPicker isAdmin={isAdmin} onChanged={bump} />
      </Card>

      <QualityPanel isAdmin={isAdmin} />

      <PrivacyPanel isAdmin={isAdmin} />

      <Card
        icon={<Map size={18} aria-hidden />} tint="sky"
        title="Markets"
        subtitle="Every town a search is allowed to look in. Pausing one takes it out of the queue without touching contractors already found there."
      >
        <TownBrowser key={version} isAdmin={isAdmin} onChanged={bump} />
      </Card>
    </div>
  );
}
