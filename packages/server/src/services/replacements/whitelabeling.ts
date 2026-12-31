interface Branding {
	appName: string | null;
	appDescription: string | null;
	ogImageUrl: string | null;
	customCss: string | null;
	faviconUrl: string | null;
	faviconLightUrl: string | null;
	logoUrl: string | null;
	logoLightUrl: string | null;
	loginLogoUrl: string | null;
	loginLogoLightUrl: string | null;
	loginHeading?: string | null;
	loginDescription?: string | null;
	loginTagline?: string | null;
	loginLogos?: string[];
	errorPageTitle: string | null;
	errorPageDescription: string | null;
	footerText: string | null;
	passwordResetGuide: string | null;
	supportEmail: string | null;
	docsUrl: string | null;
	supportUrl: string | null;
}

export const getPublicWhitelabelingConfig =
	async (): Promise<Branding | null> => null;
