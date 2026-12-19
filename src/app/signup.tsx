import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { Alert, KeyboardAvoidingView, Platform, ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Button, Field, styles, Text } from '../components/ui';
import { getSignupPolicy, type SignupPolicy } from '../lib/api';
import { supabase } from '../lib/supabase';
import { colors, fs } from '../lib/theme';

/** Team Leader sign-up with email. Enforces server signup_policy (`open | invite | closed`). */
export default function SignUp() {
  const [policy, setPolicy] = useState<SignupPolicy | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [sentTo, setSentTo] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    getSignupPolicy()
      .then((p) => {
        if (active) setPolicy(p);
      })
      .catch(() => {
        if (active) setPolicy('closed');
      });
    return () => {
      active = false;
    };
  }, []);

  async function signUp() {
    if (policy === 'closed') {
      Alert.alert('Registration closed', 'New team sign-ups are closed on this workplace instance.');
      return;
    }
    setBusy(true);
    const { data, error } = await supabase.auth.signUp({ email: email.trim().toLowerCase(), password });
    setBusy(false);
    if (error) {
      Alert.alert('Sign up failed', error.message);
      return;
    }
    // With email confirmation on, there is no session yet: the user confirms, then signs in.
    if (!data.session) setSentTo(email.trim());
  }

  const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
  const ready = validEmail && password.length >= 8 && password === confirm;

  return (
    <SafeAreaView style={styles.screen}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
        <ScrollView
          contentContainerStyle={[
            styles.pad,
            { flexGrow: 1, justifyContent: 'center', gap: 16, maxWidth: 460, width: '100%', alignSelf: 'center' },
          ]}
          keyboardShouldPersistTaps="handled"
        >
          <View style={{ gap: 4, marginBottom: 8 }}>
            <Text style={{ fontSize: fs(26), fontWeight: '800', color: colors.text }}>Team Leader sign up</Text>
            <Text style={styles.muted}>
              Create your own team. You can then add Oversee, Staff and Onlooker accounts for your people.
            </Text>
          </View>

          {policy === null ? (
            <Text style={styles.muted}>Checking registration settings…</Text>
          ) : policy === 'closed' ? (
            <View style={[styles.card, { gap: 10 }]}>
              <Text style={styles.title}>Workplace Registration Closed</Text>
              <Text style={{ color: colors.text }}>
                Public sign-ups are disabled on this workplace instance. Ask your Team Leader or Admin for your UserID and
                password.
              </Text>
              <Button title="Back to sign in" onPress={() => router.replace('/login')} />
            </View>
          ) : sentTo ? (
            <View style={[styles.card, { gap: 10 }]}>
              <Text style={styles.title}>Check your email</Text>
              <Text style={{ color: colors.text }}>
                We sent a confirmation link to {sentTo}. Open it, then come back and sign in.
              </Text>
              <Button title="Back to sign in" onPress={() => router.replace('/login')} />
            </View>
          ) : (
            <>
              {policy === 'invite' && (
                <View style={[styles.card, { borderColor: colors.warn, gap: 4 }]}>
                  <Text style={[styles.title, { color: colors.warn }]}>Company Invite Code Required</Text>
                  <Text style={styles.muted}>
                    After verifying your email, you will need the company setup code to create a team.
                  </Text>
                </View>
              )}
              <Field
                label="Email"
                value={email}
                onChangeText={setEmail}
                autoCapitalize="none"
                autoComplete="email"
                keyboardType="email-address"
                placeholder="you@example.com"
              />
              <Field
                label="Password (min 8 characters)"
                value={password}
                onChangeText={setPassword}
                secureTextEntry
                autoComplete="new-password"
              />
              <Field
                label="Repeat password"
                value={confirm}
                onChangeText={setConfirm}
                secureTextEntry
                autoComplete="new-password"
              />
              {confirm.length > 0 && confirm !== password && (
                <Text style={{ color: colors.out }}>Passwords do not match.</Text>
              )}
              <Button title="Sign up" onPress={signUp} loading={busy} disabled={!ready} />
              <Button title="Back to sign in" variant="outline" onPress={() => router.replace('/login')} />
            </>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}
