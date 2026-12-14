import {
  Body,
  Button,
  Container,
  Head,
  Heading,
  Html,
  Link,
  Preview,
  Section,
  Text,
} from '@react-email/components';

import { resolveGreeting } from './copy';
import type { EmailCopy, EmailLocale } from './copy';
import type { AuthEmailType } from './types';

const FONT_STACK =
  "Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

const BRAND_GREEN = '#065F46';
const CREAM = '#FFFBEB';
const AMBER_INK = '#92400E';
const ACCENT = '#D97706';

const styles = {
  body: {
    margin: '0',
    padding: '24px 12px 0',
    backgroundColor: CREAM,
    color: AMBER_INK,
    fontFamily: FONT_STACK,
    WebkitTextSizeAdjust: '100%',
  },
  container: {
    width: '100%',
    maxWidth: '600px',
    margin: '0 auto',
    backgroundColor: '#FFFFFF',
    borderRadius: '10px',
    borderTop: `4px solid ${BRAND_GREEN}`,
  },
  header: {
    padding: '28px 32px 8px',
  },
  wordmark: {
    margin: '0',
    fontFamily: FONT_STACK,
    fontSize: '22px',
    lineHeight: '28px',
    fontWeight: 700,
    color: BRAND_GREEN,
  },
  content: {
    padding: '8px 32px 24px',
    fontFamily: FONT_STACK,
    fontSize: '16px',
    lineHeight: '24px',
    color: AMBER_INK,
  },
  heading: {
    margin: '0 0 16px',
    fontFamily: FONT_STACK,
    fontSize: '20px',
    lineHeight: '28px',
    fontWeight: 700,
    color: BRAND_GREEN,
  },
  paragraph: {
    margin: '0 0 12px',
    fontFamily: FONT_STACK,
    fontSize: '16px',
    lineHeight: '24px',
    color: AMBER_INK,
  },
  bodyParagraph: {
    margin: '0 0 24px',
    fontFamily: FONT_STACK,
    fontSize: '16px',
    lineHeight: '24px',
    color: AMBER_INK,
  },
  buttonWrap: {
    margin: '0 0 20px',
  },
  button: {
    display: 'inline-block',
    padding: '14px 28px',
    backgroundColor: BRAND_GREEN,
    borderRadius: '8px',
    fontFamily: FONT_STACK,
    fontSize: '16px',
    lineHeight: '20px',
    fontWeight: 600,
    color: '#FFFFFF',
    textDecoration: 'none',
  },
  fallback: {
    margin: '0 0 8px',
    fontFamily: FONT_STACK,
    fontSize: '13px',
    lineHeight: '20px',
    color: AMBER_INK,
  },
  url: {
    margin: '0',
    fontFamily: FONT_STACK,
    fontSize: '13px',
    lineHeight: '20px',
    color: AMBER_INK,
    wordBreak: 'break-all' as const,
  },
  urlLink: {
    color: AMBER_INK,
    textDecoration: 'underline',
  },
  codeWrap: {
    margin: '0 0 24px',
    backgroundColor: CREAM,
    borderRadius: '8px',
    textAlign: 'center' as const,
    padding: '18px 24px',
  },
  code: {
    margin: '0',
    fontFamily: FONT_STACK,
    fontSize: '28px',
    lineHeight: '34px',
    fontWeight: 700,
    letterSpacing: '6px',
    color: BRAND_GREEN,
  },
  footer: {
    width: '100%',
    maxWidth: '600px',
    margin: '0 auto',
    padding: '16px 12px 24px',
    backgroundColor: CREAM,
  },
  footerText: {
    margin: '0 0 4px',
    textAlign: 'center' as const,
    fontFamily: FONT_STACK,
    fontSize: '12px',
    lineHeight: '18px',
    color: AMBER_INK,
  },
  footerNote: {
    margin: '0',
    textAlign: 'center' as const,
    fontFamily: FONT_STACK,
    fontSize: '12px',
    lineHeight: '18px',
    color: AMBER_INK,
  },
  accent: {
    color: ACCENT,
  },
};

export interface AuthEmailProps {
  type: AuthEmailType;
  locale: EmailLocale;
  copy: EmailCopy;
  url?: string;
  code?: string;
  name?: string;
}

export function AuthEmail({
  type,
  locale,
  copy,
  url,
  code,
  name,
}: AuthEmailProps) {
  const isCodeOnly = type === 'reauthentication';
  const greeting = resolveGreeting(copy.greeting, name);

  return (
    <Html lang={locale}>
      <Head>
        <meta name="color-scheme" content="light" />
        <meta name="supported-color-schemes" content="light" />
        <title>Chatteo</title>
      </Head>
      <Preview>{copy.preheader}</Preview>
      <Body style={styles.body}>
        <Container style={styles.container}>
          <Section style={styles.header}>
            <Text style={styles.wordmark}>Chatteo</Text>
          </Section>
          <Section style={styles.content}>
            <Heading as="h1" style={styles.heading}>
              {copy.heading}
            </Heading>
            <Text style={styles.paragraph}>{greeting}</Text>
            <Text style={styles.bodyParagraph}>{copy.body}</Text>
            {isCodeOnly ? (
              <Section style={styles.codeWrap}>
                <Text style={styles.code}>{code}</Text>
              </Section>
            ) : (
              <>
                <Section style={styles.buttonWrap}>
                  <Button href={url} style={styles.button} target="_blank">
                    {copy.cta}
                  </Button>
                </Section>
                <Text style={styles.fallback}>{copy.fallback}</Text>
                <Text style={styles.url}>
                  <Link href={url} style={styles.urlLink}>
                    {url}
                  </Link>
                </Text>
              </>
            )}
          </Section>
        </Container>
        <Container style={styles.footer}>
          <Text style={styles.footerText}>
            Chatteo <span style={styles.accent}>&middot;</span> app.chatteo.co{' '}
            <span style={styles.accent}>&middot;</span> chatteo.co
          </Text>
          <Text style={styles.footerNote}>{copy.footerNote}</Text>
        </Container>
      </Body>
    </Html>
  );
}
