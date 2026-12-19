import { Link } from 'expo-router';
import { useEffect, useState } from 'react';
import { Alert, KeyboardAvoidingView, Platform, ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { BrandMark } from '../components/BrandMark';
import { Button, Field, styles, Text } from '../components/ui';
import { getSignupPolicy, resolveLogin, type SignupPolicy } from '../lib/api';
import { useBrand } from '../lib/brand';
import { supabase } from '../lib/supabase';
import { colors, fs } from '../lib/theme';

/** One login panel for everyone: UserID, Username or email + password. */
export default function Login() {
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [signupPolicy, setSignupPolicy] = useState<SignupPolicy>('closed');
  // The company look of the last team on this phone.
  const { theme, companyName } = useBrand();

  useEffect(() => {
    let active = true;
    getSignupPolicy()
      .then((policy) => {
        if (active) setSignupPolicy(policy);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  async function signIn() {
    setBusy(true);
    setErrorMsg(null);
    try {
      const email = await resolveLogin(login);
      const { error } = await supabase.auth.signInWithPassword({ email, password });
      if (error) {
        const friendly = /invalid login credentials|banned/i.test(error.message)
          ? 'Wrong login or password.'
          : error.message;
        setErrorMsg(friendly);
        Alert.alert('Sign in failed', friendly);
      }
    } catch (e) {
      const msg = (e as Error).message;
      setErrorMsg(msg);
      Alert.alert('Sign in failed', msg);
    } finally {
      setBusy(false);
    }
  }

  const ready = login.trim().length >= 3 && password.length >= 6;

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
          <View style={{ gap: 8, marginBottom: 12 }}>
            {theme.logo && <BrandMark size={56} />}
            <Text style={{ fontSize: fs(28), fontWeight: '800', color: colors.text }}>
              {companyName ?? 'Stock Overseee'}
            </Text>
            <Text style={styles.muted}>
              {companyName ? 'Stock Overseee · warehouse & store stock, by scan.' : 'Warehouse & store stock, by scan.'}
            </Text>
          </View>

          <Field
            label="UserID / Username / Email"
            value={login}
            onChangeText={(v) => {
              setLogin(v);
              setErrorMsg(null);
            }}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="username"
            keyboardType="email-address"
          />
          <Field
            label="Password"
            value={password}
            onChangeText={(v) => {
              setPassword(v);
              setErrorMsg(null);
            }}
            secureTextEntry
            autoComplete="password"
            onSubmitEditing={() => ready && signIn()}
          />
          {errorMsg ? (
            <View
              style={{
                borderWidth: 1,
                borderColor: colors.out,
                backgroundColor: colors.card,
                borderRadius: 10,
                padding: 10,
              }}
            >
              <Text style={{ color: colors.out, fontWeight: '700' }}>{errorMsg}</Text>
            </View>
          ) : null}
          <Button title="Sign in" onPress={signIn} loading={busy} disabled={!ready} />

          <View style={{ alignItems: 'center', gap: 6, marginTop: 8 }}>
            <Text style={styles.muted}>Team members: ask your Team Leader for a UserID.</Text>
            {signupPolicy !== 'closed' && (
              <Link href="/signup" style={{ color: colors.primary, fontWeight: '700', fontSize: fs(15), padding: 6 }}>
                New Team Leader? Sign up with email
              </Link>
            )}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}
