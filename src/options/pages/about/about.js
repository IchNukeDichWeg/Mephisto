export default {
    title: 'About',
    page: {
        onInit() {
            document.getElementById('about_version').textContent = 'v' + chrome.runtime.getManifest().version;
            MephistoI18n.apply(document);   // the shell translated the document before this page was injected
        }
    }
};
