import { define } from "../../framework/require.js";

define({
    title: 'About',
    // no SettingsPage here to translate the error-codes line
    page: {onInit() { MephistoI18n.apply(document); }}
});
