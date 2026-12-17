import { define } from "../../framework/require.js";

define({
    title: 'Getting Started',
    // the shell translated the document before this page was injected
    page: {onInit() { MephistoI18n.apply(document); }}
});
