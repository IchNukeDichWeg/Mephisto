// The registry the panel's files publish into (self.MephistoParts.<name>), loaded before all of them.
// A plain assignment, so it is always this script's own property: window's named access reaches content
// scripts, and a page element or frame called MephistoParts must never stand in for it.
self.MephistoParts = {};
