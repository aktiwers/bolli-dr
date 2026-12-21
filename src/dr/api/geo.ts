// A viewer abroad: once DR refuses a stream, or the TV's player cannot play one, DR is asked where it places the
// viewer, and a viewer abroad is told so in DR's own words. Nothing is asked while streams play, and DR's answer
// stands until the network changes. DR's TV app offers no viewing in the EU on a TV (DR lets a viewer there watch
// on a computer, tablet or phone) and says so; a viewer in the EU gets those words.

import { postJson } from '../../core/http.js';
import { onNetwork } from '../../core/network.js';
import { NEW_API } from './backend.js';

/** DR's player's words for a stream refused abroad */
var ONLY_DK = 'Indholdet er kun tilgængeligt i Danmark, Grønland og Færøerne';
/** And its TV app's for a viewer in the EU */
var IN_EU = ONLY_DK + '. Befinder du dig indenfor EU/EØS har du mulighed for at se programmer på din computer, ' +
    'tablet eller telefon ved at logge ind med NemID eller MitID.';

/** DR's answer, asked for or given (another network, or a VPN, may place the viewer elsewhere: forgotten then) */
var kept: Promise<string> | null = null;
onNetwork(function () {
    kept = null;
});

/** DR's words for a refused stream, by where DR places the viewer: '' in Denmark, or when DR could not be asked
 * (not kept: the next refusal asks again) */
export function refusal(): Promise<string> {
    var asked = kept = kept || postJson<{ geoLocation?: string }>(NEW_API + '/geolocation', {}).then(function (place) {
        var at = place && place.geoLocation;
        return at === 'eu' ? IN_EU : at === 'abroad' ? ONLY_DK : '';
    });
    return asked.then(null, function () {
        if (kept === asked) {
            kept = null;
        }
        return '';
    });
}
